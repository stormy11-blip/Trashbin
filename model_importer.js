(function () {
	let action, blender_setting, flip_setting, scale_setting;
	const THREE_VER = '0.128.0';
	const CDN = `https://cdn.jsdelivr.net/npm/three@${THREE_VER}/examples/js/`;
	const SCRIPTS = {
		inflate: CDN + 'libs/inflate.min.js',
		fflate: CDN + 'libs/fflate.min.js',
		gltf: CDN + 'loaders/GLTFLoader.js',
		fbx: CDN + 'loaders/FBXLoader.js',
		jszip: 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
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

	async function getJSZip() {
		if (window.JSZip) return window.JSZip;
		await loadScript('jszip');
		if (!window.JSZip) throw new Error('Could not load the zip library');
		return window.JSZip;
	}

	async function getLoader(ext, manager) {
		if (ext === 'glb' || ext === 'gltf') {
			await loadScript('gltf');
			return new THREE.GLTFLoader(manager);
		}
		if (ext === 'fbx') {
			await loadScript('inflate', true);
			await loadScript('fflate', true);
			await loadScript('fbx');
			return new THREE.FBXLoader(manager);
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
	function imageToTexture(map, cache, names) {
		if (!map || !map.image) return null;
		const img = map.image;
		const w = img.width || img.naturalWidth || 16;
		const h = img.height || img.naturalHeight || 16;
		const src = img.currentSrc || img.src;
		const key = src || img;
		if (cache.has(key)) return cache.get(key);
		try {
			const c = document.createElement('canvas');
			c.width = w; c.height = h;
			const ctx = c.getContext('2d');
			ctx.drawImage(img, 0, 0);
			const name = (names && src && names.get(src)) || ((map.name || 'texture') + '.png');
			const tex = new Texture({ name }).fromDataURL(c.toDataURL('image/png')).add(false);
			let pixels = null;
			try { pixels = ctx.getImageData(0, 0, w, h).data; } catch (e) {}
			const info = { tex, w, h, pixels, specFlip: map.flipY !== false, noFlipHits: 0, flipHits: 0 };
			cache.set(key, info);
			return info;
		} catch (e) {
			console.warn('Texture import failed', e);
			return null;
		}
	}

	function isTransparentAt(info, u, vTop) {
		const x = Math.min(info.w - 1, Math.max(0, Math.floor(u * info.w)));
		const y = Math.min(info.h - 1, Math.max(0, Math.floor(vTop * info.h)));
		return info.pixels[(y * info.w + x) * 4 + 3] < 13;
	}

	// Some exporters (including old Blockbench versions) write glTF UVs upside down.
	// Count how many faces land on transparent texels each way and pick the better one.
	function decideFlip(info) {
		const mode = flip_setting ? flip_setting.value : 'auto';
		if (mode === 'on') return true;
		if (mode === 'off') return false;
		if (info.pixels && info.noFlipHits !== info.flipHits) {
			return info.flipHits < info.noFlipHits;
		}
		return info.specFlip; // FBX etc. = flip, glTF (flipY=false) = no flip
	}

	function indexOf(geo, count) {
		return geo.index ? geo.index.array : Array.from({ length: count }, (_, i) => i);
	}

	// Which material each triangle uses (meshes can have several, split into groups)
	function triMaterialIndices(geo, triCount) {
		const arr = new Uint16Array(triCount);
		if (geo.groups && geo.groups.length) {
			for (const g of geo.groups) {
				const start = Math.floor(g.start / 3);
				const end = Math.min(triCount, Math.floor((g.start + g.count) / 3));
				for (let t = start; t < end; t++) arr[t] = g.materialIndex || 0;
			}
		}
		return arr;
	}

	// UVs of a triangle, shifted into the 0-1 tile that holds its centre (handles repeating textures)
	function triUVs(uvAttr, a, b, c) {
		const u = [uvAttr.getX(a), uvAttr.getX(b), uvAttr.getX(c)];
		const v = [uvAttr.getY(a), uvAttr.getY(b), uvAttr.getY(c)];
		const du = Math.floor((u[0] + u[1] + u[2]) / 3);
		const dv = Math.floor((v[0] + v[1] + v[2]) / 3);
		return { u: u.map((x) => x - du), v: v.map((x) => x - dv) };
	}

	function buildMeshes(root, scale, names) {
		const created = [];
		const texCache = new Map();
		const meshObjs = [];
		root.updateWorldMatrix(true, true);
		root.traverse((obj) => {
			if (obj.isMesh && obj.geometry && obj.geometry.attributes.position) meshObjs.push(obj);
		});

		// Pass 1: load every material's texture and work out UV orientation per texture
		const prepared = new Map();
		for (const obj of meshObjs) {
			const geo = obj.geometry;
			const index = indexOf(geo, geo.attributes.position.count);
			const triCount = Math.floor(index.length / 3);
			const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
			const infos = mats.map((m) => m && imageToTexture(m.map, texCache, names));
			const triMat = triMaterialIndices(geo, triCount);
			prepared.set(obj, { index, triCount, infos, triMat });

			const uvAttr = geo.attributes.uv;
			if (!uvAttr) continue;
			for (let t = 0; t < triCount; t++) {
				const info = infos[triMat[t]] || infos[0];
				if (!info || !info.pixels) continue;
				const q = triUVs(uvAttr, index[t * 3], index[t * 3 + 1], index[t * 3 + 2]);
				const cu = (q.u[0] + q.u[1] + q.u[2]) / 3;
				const cv = (q.v[0] + q.v[1] + q.v[2]) / 3;
				if (isTransparentAt(info, cu, cv)) info.noFlipHits++;
				if (isTransparentAt(info, cu, 1 - cv)) info.flipHits++;
			}
		}
		texCache.forEach((info) => {
			Project.texture_width = Math.max(Project.texture_width || 0, info.w);
			Project.texture_height = Math.max(Project.texture_height || 0, info.h);
			info.flip = decideFlip(info);
		});

		// Pass 2: build the meshes
		const tw = Project.texture_width || 16;
		const th = Project.texture_height || 16;
		lastResolution = [tw, th];
		const v = new THREE.Vector3();

		for (const obj of meshObjs) {
			const geo = obj.geometry;
			const pos = geo.attributes.position;
			const uvAttr = geo.attributes.uv;
			const { index, triCount, infos, triMat } = prepared.get(obj);

			const mesh = new Mesh({ name: obj.name || 'mesh', vertices: {} });
			const keys = [];
			for (let i = 0; i < pos.count; i++) {
				v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld).multiplyScalar(scale);
				keys.push(mesh.addVertices([v.x, v.y, v.z])[0]);
			}

			for (let t = 0; t < triCount; t++) {
				const i = t * 3;
				const ids = [keys[index[i]], keys[index[i + 1]], keys[index[i + 2]]];
				if (new Set(ids).size < 3) continue;
				const info = infos[triMat[t]] || infos[0];
				const flipV = info ? info.flip : true;
				const uv = {};
				if (uvAttr) {
					const q = triUVs(uvAttr, index[i], index[i + 1], index[i + 2]);
					ids.forEach((id, n) => {
						uv[id] = [q.u[n] * tw, (flipV ? 1 - q.v[n] : q.v[n]) * th];
					});
				} else {
					ids.forEach((id) => { uv[id] = [0, 0]; });
				}
				const face = new MeshFace(mesh, { vertices: ids, uv });
				if (info) face.texture = info.tex.uuid;
				mesh.addFaces(face);
			}
			mesh.init();
			created.push(mesh);
		}
		return created;
	}

	const MODEL_EXTS = ['glb', 'gltf', 'fbx', 'blend'];
	const RESOURCE_MIME = {
		png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
		gif: 'image/gif', bmp: 'image/bmp', bin: 'application/octet-stream',
	};
	const extOf = (n) => (n.split('.').pop() || '').toLowerCase();
	const baseName = (p) => p.replace(/\\/g, '/').split('/').pop();
	const normPath = (p) => p.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '').replace(/\/\.\//g, '/').replace(/\/+/g, '/').toLowerCase();

	// Turn the picked files (models, zips, loose textures/.bin) into models + resources
	async function expandFiles(files) {
		const models = [], resources = [];
		const addEntry = (path, buffer, fsPath) => {
			const ext = extOf(path);
			if (MODEL_EXTS.includes(ext)) models.push({ name: baseName(path), path, ext, buffer, fsPath });
			else if (RESOURCE_MIME[ext]) resources.push({ path, buffer });
		};
		for (const f of files) {
			if (extOf(f.name || '') === 'zip') {
				const JSZip = await getJSZip();
				const zip = await JSZip.loadAsync(toArrayBuffer(f.content));
				const entries = Object.values(zip.files).filter((e) => !e.dir && !/(^|\/)(__MACOSX\/|\._)/.test(e.name));
				for (const e of entries) {
					const ext = extOf(e.name);
					if (MODEL_EXTS.includes(ext) || RESOURCE_MIME[ext]) addEntry(e.name, await e.async('arraybuffer'), null);
				}
			} else {
				const ext = extOf(f.name || '');
				addEntry(f.name, ext === 'blend' ? null : toArrayBuffer(f.content), f.path);
			}
		}
		return { models, resources };
	}

	// Lets loaders find textures / .bin files that live in the zip, via blob URLs
	function makeManager(model, resources) {
		const byPath = new Map(), byBase = new Map(), blobs = [], names = new Map();
		resources.forEach((r) => {
			byPath.set(normPath(r.path), r);
			byBase.set(baseName(r.path).toLowerCase(), r);
		});
		const dir = model.path.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
		const blobFor = (r) => {
			if (!r.url) {
				r.url = URL.createObjectURL(new Blob([r.buffer], { type: RESOURCE_MIME[extOf(r.path)] }));
				blobs.push(r.url);
				names.set(r.url, baseName(r.path));
			}
			return r.url;
		};
		const state = { started: false, finished: false, resolve: null };
		const manager = new THREE.LoadingManager();
		manager.onStart = () => { state.started = true; };
		manager.onLoad = () => { state.finished = true; if (state.resolve) state.resolve(); };
		manager.setURLModifier((url) => {
			if (/^(data|blob):/.test(url)) return url;
			let clean = url.split('?')[0];
			try { clean = decodeURIComponent(clean); } catch (e) {}
			clean = normPath(clean);
			const r = byPath.get(normPath(dir + '/' + clean)) || byPath.get(clean) || byBase.get(baseName(clean));
			return r ? blobFor(r) : url;
		});
		return {
			manager,
			names,
			// Resolves once every texture the loader started fetching has finished
			whenLoaded: () => (!state.started || state.finished)
				? Promise.resolve()
				: new Promise((res) => { state.resolve = res; setTimeout(res, 15000); }),
			cleanup: () => blobs.forEach((u) => URL.revokeObjectURL(u)),
		};
	}

	// Blockbench may resize the project when textures finish loading, which would
	// rescale every UV. Wait for the images, then put the resolution back.
	async function lockResolution(textures) {
		const [tw, th] = lastResolution;
		for (let i = 0; i < 30; i++) {
			if (textures.every((t) => !t.img || t.img.complete)) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		let changed = false;
		if (Project.texture_width !== tw || Project.texture_height !== th) {
			Project.texture_width = tw;
			Project.texture_height = th;
			changed = true;
		}
		textures.forEach((t) => {
			if ('uv_width' in t && (t.uv_width !== tw || t.uv_height !== th)) {
				t.uv_width = tw;
				t.uv_height = th;
				changed = true;
			}
		});
		if (changed) Canvas.updateAll();
	}

	async function importModel(model, resources) {
		let buffer = model.buffer, loaderExt = model.ext;

		if (model.ext === 'blend') {
			let path = model.fsPath;
			if (!path) {
				if (!isApp) throw new Error('.blend import needs the Blockbench desktop app (it calls Blender to convert the file).');
				path = require('path').join(require('os').tmpdir(), 'bb_import_' + Date.now() + '.blend');
				require('fs').writeFileSync(path, Buffer.from(model.buffer));
			}
			Blockbench.showQuickMessage('Converting with Blender…', 3000);
			buffer = await convertBlend(path);
			loaderExt = 'glb';
		}

		const ctx = makeManager(model, resources);
		try {
			const loader = await getLoader(loaderExt, ctx.manager);
			const scene = await parseWith(loader, loaderExt, buffer);
			await ctx.whenLoaded();

			// glTF is in meters, FBX usually in cm; Blockbench uses 16 units per block (~1 m)
			const mult = Number(scale_setting && scale_setting.value) || 1;
			const scale = (loaderExt === 'fbx' ? 0.16 : 16) * mult;

			Undo.initEdit({ outliner: true, elements: [], textures: [] });
			const meshes = buildMeshes(scene, scale, ctx.names);
			if (!meshes.length) {
				Undo.cancelEdit();
				throw new Error('No meshes found in ' + model.name);
			}
			Undo.finishEdit('Import 3D model', { outliner: true, elements: meshes, textures: Texture.all });
			Canvas.updateAll();
			await lockResolution(Texture.all.slice());
			Blockbench.showQuickMessage(`Imported ${meshes.length} mesh(es) from ${model.name}${note}`, 4000);
		} finally {
			ctx.cleanup();
		}
	}

	function startImport() {
		if (!Project) {
			Blockbench.showQuickMessage('Create or open a project first (Generic Model works best).', 3000);
			return;
		}
		Blockbench.import(
			{
				extensions: ['glb', 'gltf', 'fbx', 'blend', 'zip', 'bin', 'png', 'jpg', 'jpeg', 'webp'],
				type: '3D Model or .zip bundle',
				readtype: 'binary',
				multiple: true,
			},
			async (files) => {
				try {
					const { models, resources } = await expandFiles(files);
					if (!models.length) throw new Error('No .glb, .gltf, .fbx or .blend model found in the selection.');
					for (const m of models) {
						try { await importModel(m, resources); }
						catch (e) {
							console.error(e);
							Blockbench.showMessageBox({ title: 'Import failed: ' + m.name, message: String(e.message || e) });
						}
					}
				} catch (e) {
					console.error(e);
					Blockbench.showMessageBox({ title: 'Import failed', message: String(e.message || e) });
				}
			}
		);
	}

	Plugin.register('model_importer', {
		title: 'GLB / FBX / Blend Importer',
		author: 'You',
		description: 'Import .glb, .gltf, .fbx and .blend files, or .zip bundles containing them (with textures and .bin files), as editable meshes. .blend requires the desktop app and Blender installed.',
		icon: 'upload_file',
		version: '1.0.5',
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
			flip_setting = new Setting('import_flip_v', {
				name: 'Importer: flip texture V',
				category: 'general',
				description: 'Some exporters write upside-down UVs. Auto detects this from the texture; override if textures look flipped.',
				type: 'select',
				value: 'auto',
				options: { auto: 'Auto-detect', on: 'Always flip', off: 'Never flip' },
			});
			scale_setting = new Setting('import_scale_multiplier', {
				name: 'Importer: scale multiplier',
				category: 'general',
				description: 'Multiplies the size of imported models. Use e.g. 0.05 for very large models.',
				type: 'number',
				value: 1,
				min: 0.0001,
				max: 1000,
				step: 0.01,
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
			if (flip_setting) flip_setting.delete();
			if (scale_setting) scale_setting.delete();
		},
	});
})();
