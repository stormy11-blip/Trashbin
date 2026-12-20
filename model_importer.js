(function () {
	let action, blender_setting;
	const THREE_VER = '0.128.0';
	const CDN = `https://cdn.jsdelivr.net/npm/three@${THREE_VER}/examples/js/`;
	const SCRIPTS = {
		inflate: CDN + 'libs/inflate.min.js',
		fflate: CDN + 'libs/fflate.min.js',
		gltf: CDN + 'loaders/GLTFLoader.js',
		fbx: CDN + 'loaders/FBXLoader.js',
	};
	const loaded = {};

	function loadScript(key, optional) {
		if (loaded[key]) return loaded[key];
		loaded[key] = new Promise((resolve, reject) => {
			const s = document.createElement('script');
			s.src = SCRIPTS[key];
			s.onload = resolve;
			s.onerror = () => (optional ? resolve() : reject(new Error('Failed to load ' + SCRIPTS[key])));
			document.head.appendChild(s);
		});
		return loaded[key];
	}

	async function getLoader(ext) {
		if (ext === 'glb' || ext === 'gltf') {
			await loadScript('gltf');
			return new THREE.GLTFLoader();
		}
		if (ext === 'fbx') {
			await loadScript('inflate', true);
			await loadScript('fflate', true);
			await loadScript('fbx');
			return new THREE.FBXLoader();
		}
		throw new Error('Unsupported format: ' + ext);
	}

	function toArrayBuffer(content) {
		if (content instanceof ArrayBuffer) return content;
		if (content && content.buffer instanceof ArrayBuffer) {
			return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}
		if (typeof content === 'string') {
			const arr = new Uint8Array(content.length);
			for (let i = 0; i < content.length; i++) arr[i] = content.charCodeAt(i) & 0xff;
			return arr.buffer;
		}
		throw new Error('Could not read file contents');
	}

	function parseWith(loader, ext, buffer) {
		return new Promise((resolve, reject) => {
			if (ext === 'fbx') {
				try { resolve(loader.parse(buffer, '')); } catch (e) { reject(e); }
			} else {
				loader.parse(buffer, '', (gltf) => resolve(gltf.scene), reject);
			}
		});
	}

	// --- .blend: convert to .glb through the Blender CLI (desktop app only) ---
	function convertBlend(path) {
		return new Promise((resolve, reject) => {
			if (!isApp) return reject(new Error('.blend import needs the Blockbench desktop app (it calls Blender to convert the file).'));
			const cp = require('child_process');
			const os = require('os');
			const nodePath = require('path');
			const out = nodePath.join(os.tmpdir(), 'bb_import_' + Date.now() + '.glb');
			const exe = (blender_setting && blender_setting.value) || 'blender';
			const py = `import bpy\nbpy.ops.export_scene.gltf(filepath=r"${out}", export_format='GLB', export_apply=True)`;
			cp.execFile(exe, ['--background', path, '--python-expr', py], { timeout: 120000 }, (err) => {
				if (err) return reject(new Error('Blender failed. Set the Blender executable path in Settings > General. ' + err.message));
				try {
					const buf = require('fs').readFileSync(out);
					require('fs').unlink(out, () => {});
					resolve(toArrayBuffer(buf));
				} catch (e) { reject(e); }
			});
		});
	}

	// --- Three.js scene -> Blockbench meshes ---
	function imageToTexture(map, cache) {
		if (!map || !map.image) return null;
		const img = map.image;
		const w = img.width || img.naturalWidth || 16;
		const h = img.height || img.naturalHeight || 16;
		if (cache.has(img)) return cache.get(img);
		try {
			const c = document.createElement('canvas');
			c.width = w; c.height = h;
			c.getContext('2d').drawImage(img, 0, 0);
			const tex = new Texture({ name: (map.name || 'texture') + '.png' }).fromDataURL(c.toDataURL('image/png')).add(false);
			const info = { tex, w, h, flipY: map.flipY };
			cache.set(img, info);
			return info;
		} catch (e) {
			console.warn('Texture import failed', e);
			return null;
		}
	}

	function buildMeshes(root, scale) {
		const created = [];
		const texCache = new Map();
		root.updateWorldMatrix(true, true);
		const v = new THREE.Vector3();

		root.traverse((obj) => {
			if (!obj.isMesh || !obj.geometry) return;
			const geo = obj.geometry;
			const pos = geo.attributes.position;
			if (!pos) return;
			const uvAttr = geo.attributes.uv;
			const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
			const info = mat && imageToTexture(mat.map, texCache);
			const tex = info && info.tex;
			if (info) {
				// UVs are stored in project-resolution space, so match it to the texture
				Project.texture_width = Math.max(Project.texture_width || 0, info.w);
				Project.texture_height = Math.max(Project.texture_height || 0, info.h);
			}
			const tw = Project.texture_width || 16;
			const th = Project.texture_height || 16;
			// glTF uses a top-left UV origin (flipY=false); FBX/others use bottom-left
			const flipV = info ? info.flipY !== false : true;

			const mesh = new Mesh({ name: obj.name || 'mesh', vertices: {} });
			const keys = [];
			for (let i = 0; i < pos.count; i++) {
				v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld).multiplyScalar(scale);
				keys.push(mesh.addVertices([v.x, v.y, v.z])[0]);
			}

			const index = geo.index ? geo.index.array : Array.from({ length: pos.count }, (_, i) => i);
			for (let i = 0; i + 2 < index.length; i += 3) {
				const ids = [keys[index[i]], keys[index[i + 1]], keys[index[i + 2]]];
				if (new Set(ids).size < 3) continue;
				const uv = {};
				ids.forEach((id, n) => {
					const vi = index[i + n];
					uv[id] = uvAttr ? [uvAttr.getX(vi) * tw, (flipV ? 1 - uvAttr.getY(vi) : uvAttr.getY(vi)) * th] : [0, 0];
				});
				const face = new MeshFace(mesh, { vertices: ids, uv });
				if (tex) face.texture = tex.uuid;
				mesh.addFaces(face);
			}
			mesh.init();
			created.push(mesh);
		});
		return created;
	}

	async function importFile(file) {
		const name = file.name || '';
		const ext = name.split('.').pop().toLowerCase();
		let buffer, loaderExt = ext;

		if (ext === 'blend') {
			if (!file.path) throw new Error('Could not get the file path for the .blend file.');
			Blockbench.showQuickMessage('Converting with Blender…', 3000);
			buffer = await convertBlend(file.path);
			loaderExt = 'glb';
		} else {
			buffer = toArrayBuffer(file.content);
		}

		const loader = await getLoader(loaderExt);
		const scene = await parseWith(loader, loaderExt, buffer);

		// glTF is in meters, FBX usually in cm; Blockbench uses 16 units per block (~1 m)
		const scale = loaderExt === 'fbx' ? 0.16 : 16;

		Undo.initEdit({ outliner: true, elements: [], textures: [] });
		const meshes = buildMeshes(scene, scale);
		if (!meshes.length) {
			Undo.cancelEdit();
			throw new Error('No meshes found in ' + name);
		}
		Undo.finishEdit('Import 3D model', { outliner: true, elements: meshes, textures: Texture.all });
		Canvas.updateAll();
		Blockbench.showQuickMessage(`Imported ${meshes.length} mesh(es) from ${name}`, 2500);
	}

	function startImport() {
		if (!Project) {
			Blockbench.showQuickMessage('Create or open a project first (Generic Model works best).', 3000);
			return;
		}
		Blockbench.import(
			{
				extensions: ['glb', 'gltf', 'fbx', 'blend'],
				type: '3D Model',
				readtype: 'binary',
				multiple: true,
			},
			async (files) => {
				for (const f of files) {
					try { await importFile(f); }
					catch (e) {
						console.error(e);
						Blockbench.showMessageBox({ title: 'Import failed', message: String(e.message || e) });
					}
				}
			}
		);
	}

	Plugin.register('model_importer', {
		title: 'GLB / FBX / Blend Importer',
		author: 'You',
		description: 'Import .glb, .gltf, .fbx and .blend files as editable meshes. .blend requires the desktop app and Blender installed.',
		icon: 'upload_file',
		version: '1.0.1',
		min_version: '4.8.0',
		variant: 'both',
		onload() {
			blender_setting = new Setting('blender_executable_path', {
				name: 'Blender executable',
				category: 'general',
				description: 'Path to the Blender executable, used to import .blend files. Leave as "blender" if it is on your PATH.',
				type: 'text',
				value: 'blender',
			});
			action = new Action('import_3d_models', {
				name: 'Import GLB / FBX / Blend',
				description: 'Import a .glb, .fbx or .blend file as meshes',
				icon: 'upload_file',
				click: startImport,
			});
			MenuBar.addAction(action, 'file.import');
		},
		onunload() {
			if (action) action.delete();
			if (blender_setting) blender_setting.delete();
		},
	});
})();
