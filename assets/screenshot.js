(function () {
	'use strict';

	const DESKTOP_WIDTH = 1320;
	const MAX_CANVAS_PIXELS = 16000000;
	const MAX_CANVAS_DIM = 8192;
	const FETCH_CONCURRENCY = 6;
	const DIRECT_TIMEOUT_MS = 5000;
	const PROXY_TIMEOUT_MS = 8000;

	let libPromise = null;
	let activeCapture = null;

	function getBasePath() {
		const state = window.__PAPER_HN__;
		return state && typeof state.basePath === 'string' ? state.basePath : '.';
	}

	function loadModernScreenshot() {
		if (window.modernScreenshot && typeof window.modernScreenshot.domToBlob === 'function') {
			return Promise.resolve(window.modernScreenshot);
		}
		if (libPromise) return libPromise;
		libPromise = new Promise((resolve, reject) => {
			const script = document.createElement('script');
			script.src = `${getBasePath()}/assets/modern-screenshot.js`;
			script.onload = () => {
				if (window.modernScreenshot && typeof window.modernScreenshot.domToBlob === 'function') {
					resolve(window.modernScreenshot);
				} else {
					libPromise = null;
					reject(new Error('Screenshot library failed to initialize.'));
				}
			};
			script.onerror = () => {
				libPromise = null;
				reject(new Error('Could not load screenshot library.'));
			};
			document.head.appendChild(script);
		});
		return libPromise;
	}

	function blobToDataUrl(blob) {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onloadend = () => {
				if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
					resolve(reader.result);
				} else {
					reject(new Error('Failed to encode image blob.'));
				}
			};
			reader.onerror = () => reject(reader.error || new Error('Failed to read image blob.'));
			reader.readAsDataURL(blob);
		});
	}

	async function fetchImageBlob(url, timeoutMs) {
		const controller = typeof AbortController === 'function' ? new AbortController() : null;
		const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
		try {
			const res = await fetch(url, {
				mode: 'cors',
				credentials: 'omit',
				signal: controller ? controller.signal : undefined,
			});
			if (!res.ok) return null;
			const contentType = (res.headers.get('content-type') || '').toLowerCase();
			if (contentType && contentType.includes('text/html')) return null;
			const blob = await res.blob();
			if (!blob || !blob.size) return null;
			if (blob.type && blob.type.toLowerCase().includes('text/html')) return null;
			return await blobToDataUrl(blob);
		} catch {
			return null;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	async function resolveImageDataUrl(rawUrl) {
		if (!rawUrl || typeof rawUrl !== 'string') return null;
		if (rawUrl.startsWith('data:')) return rawUrl;

		let absUrl = rawUrl;
		try {
			absUrl = new URL(rawUrl, document.baseURI).href;
		} catch {
			return null;
		}

		// Tier 1: direct CORS fetch
		const direct = await fetchImageBlob(absUrl, DIRECT_TIMEOUT_MS);
		if (direct) return direct;

		// Tier 2: CORS image proxy fallback for remote http(s) URLs
		if (/^https?:\/\//i.test(absUrl)) {
			const proxied = await fetchImageBlob(
				`https://wsrv.nl/?url=${encodeURIComponent(absUrl)}`,
				PROXY_TIMEOUT_MS
			);
			if (proxied) return proxied;
		}

		// Tier 3: caller swaps card to its built-in SVG plate
		return null;
	}

	async function mapWithConcurrency(items, limit, worker) {
		const results = new Map();
		let nextIndex = 0;
		const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (nextIndex < items.length) {
				const idx = nextIndex++;
				const item = items[idx];
				results.set(item, await worker(item));
			}
		});
		await Promise.all(runners);
		return results;
	}

	function waitForImage(img, timeoutMs) {
		if (img.complete) return Promise.resolve();
		return new Promise((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				img.removeEventListener('load', done);
				img.removeEventListener('error', done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			img.addEventListener('load', done, { once: true });
			img.addEventListener('error', done, { once: true });
		});
	}

	function classifyCardImages(doc) {
		doc.querySelectorAll('.story-card .story-media img').forEach((img) => {
			if (!img.naturalWidth || !img.naturalHeight) return;
			const card = img.closest('.story-card');
			if (!card) return;
			card.classList.toggle('is-portrait', img.naturalHeight / img.naturalWidth > 1.2);
		});
	}

	function balanceTier3InDoc(doc) {
		const band = doc.querySelector('.band-standard');
		if (!band) return;
		const slots = Array.from(band.children);
		if (!slots.length) return;
		const fillers = Array.from(band.querySelectorAll('.tier3-plate[data-auto-fill]'));
		if (!fillers.length) return;

		for (const filler of fillers) {
			filler.hidden = true;
			filler.style.height = '';
		}

		const rows = [];
		for (const slot of slots) {
			const rect = slot.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			let row = rows.find((r) => Math.abs(r.top - rect.top) < 12);
			if (!row) {
				row = { top: rect.top, items: [] };
				rows.push(row);
			}
			row.items.push({ el: slot, rect });
		}

		const GAP_MARGIN = 11;
		const MIN_PLATE_HEIGHT = 68;
		const MAX_PLATE_HEIGHT = 140;
		const toShow = [];
		const win = doc.defaultView || window;

		for (const row of rows) {
			if (row.items.length < 2) continue;
			for (const item of row.items) {
				const filler = item.el.querySelector('.tier3-plate[data-auto-fill]');
				if (!filler) continue;
				const style = win.getComputedStyle(item.el);
				const padBottom = parseFloat(style.paddingBottom) || 0;
				const borderBottom = parseFloat(style.borderBottomWidth) || 0;
				const innerBottom = item.rect.bottom - padBottom - borderBottom;
				const owner = filler.parentElement;
				let contentBottom = item.rect.top;
				if (owner) {
					for (const child of owner.children) {
						if (child === filler || child.hidden) continue;
						const cRect = child.getBoundingClientRect();
						if (cRect.bottom > contentBottom) contentBottom = cRect.bottom;
					}
				}
				const plateHeight = Math.floor(innerBottom - contentBottom - GAP_MARGIN);
				if (plateHeight >= MIN_PLATE_HEIGHT) {
					toShow.push({ filler, height: Math.min(plateHeight, MAX_PLATE_HEIGHT) });
				}
			}
		}

		for (const { filler, height } of toShow) {
			filler.style.height = `${height}px`;
			filler.hidden = false;
		}
	}

	function swapMediaToFallback(img) {
		const media = img.parentElement;
		if (!media) return;
		const card = media.closest('.story-card');
		if (card) card.classList.remove('is-portrait');
		const fallback = media.previousElementSibling;
		if (fallback && (fallback.classList.contains('story-source-card') || fallback.classList.contains('tier3-plate'))) {
			fallback.hidden = false;
		}
		media.remove();
	}

	function buildDesktopCaptureHtml(sourcePage, imageMap) {
		const headParts = [
			'<meta charset="utf-8">',
			`<base href="${document.baseURI.replace(/"/g, '&quot;')}">`,
		];

		document.head.querySelectorAll('link[rel="stylesheet"], style').forEach((el) => {
			if (el.tagName === 'LINK') {
				const href = el.getAttribute('href');
				if (href) {
					headParts.push(`<link rel="stylesheet" href="${href.replace(/"/g, '&quot;')}" crossorigin="anonymous">`);
				}
			} else if (el.tagName === 'STYLE') {
				headParts.push(`<style>${el.textContent || ''}</style>`);
			}
		});

		headParts.push(`<style>
			html, body {
				margin: 0 !important;
				padding: 0 !important;
				background: #faf8f4 !important;
			}
			.page {
				width: ${DESKTOP_WIDTH}px !important;
				max-width: ${DESKTOP_WIDTH}px !important;
				margin: 0 !important;
				padding: 1.5rem 1.75rem 1.75rem !important;
			}
			#nav-prev,
			#nav-next,
			#nav-latest,
			#cal-popover,
			.cal-caret,
			.imprint-actions {
				display: none !important;
			}
			.cal-trigger {
				border-color: transparent !important;
				background: transparent !important;
				padding: 0 !important;
				cursor: default !important;
			}
		</style>`);

		const clonedPage = sourcePage.cloneNode(true);
		clonedPage.querySelectorAll('script').forEach((s) => s.remove());
		clonedPage.querySelectorAll('.story-media img').forEach((img) => {
			const origSrc = img.getAttribute('src');
			const dataUrl = origSrc ? imageMap.get(origSrc) : null;
			img.removeAttribute('loading');
			img.removeAttribute('decoding');
			img.removeAttribute('onerror');
			if (dataUrl) {
				img.setAttribute('src', dataUrl);
			} else {
				swapMediaToFallback(img);
			}
		});

		return `<!doctype html><html lang="en"><head>${headParts.join('')}</head><body>${clonedPage.outerHTML}</body></html>`;
	}

	function createCaptureIframe(html) {
		return new Promise((resolve, reject) => {
			const iframe = document.createElement('iframe');
			iframe.setAttribute('aria-hidden', 'true');
			iframe.tabIndex = -1;
			iframe.style.cssText = [
				'position:fixed',
				'left:-10000px',
				'top:0',
				`width:${DESKTOP_WIDTH}px`,
				'height:2400px',
				'border:0',
				'pointer-events:none',
			].join(';');

			const timer = setTimeout(() => {
				iframe.remove();
				reject(new Error('Timed out preparing desktop layout.'));
			}, 15000);

			iframe.onload = () => {
				clearTimeout(timer);
				resolve(iframe);
			};
			iframe.onerror = () => {
				clearTimeout(timer);
				iframe.remove();
				reject(new Error('Failed to create capture frame.'));
			};

			iframe.srcdoc = html;
			document.body.appendChild(iframe);
		});
	}

	function waitFrame(win) {
		return new Promise((resolve) => {
			const raf = win && typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : requestAnimationFrame;
			raf(() => raf(resolve));
		});
	}

	function computeSafeScale(width, height) {
		let scale = 2;
		if (width * scale * height * scale > MAX_CANVAS_PIXELS) {
			scale = Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
		}
		if (height * scale > MAX_CANVAS_DIM) {
			scale = Math.min(scale, MAX_CANVAS_DIM / height);
		}
		if (width * scale > MAX_CANVAS_DIM) {
			scale = Math.min(scale, MAX_CANVAS_DIM / width);
		}
		return Math.max(1, Math.min(2, Math.floor(scale * 100) / 100));
	}

	function downloadBlob(blob, filename) {
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = filename;
		a.rel = 'noopener';
		document.body.appendChild(a);
		a.click();
		a.remove();
		setTimeout(() => URL.revokeObjectURL(url), 10000);
	}

	async function captureFrontPage() {
		const sourcePage = document.querySelector('.page');
		if (!sourcePage) throw new Error('Could not find page container.');

		// Preload any lazy images in the live page so we know which ones are valid
		const liveImgs = Array.from(sourcePage.querySelectorAll('.story-media img'));
		const uniqueUrls = [];
		const seen = new Set();
		for (const img of liveImgs) {
			const src = img.getAttribute('src');
			if (src && !seen.has(src)) {
				seen.add(src);
				uniqueUrls.push(src);
			}
		}

		// Load modern-screenshot and resolve external image data URLs in parallel
		const [ms, imageMap] = await Promise.all([
			loadModernScreenshot(),
			mapWithConcurrency(uniqueUrls, FETCH_CONCURRENCY, resolveImageDataUrl),
		]);

		const html = buildDesktopCaptureHtml(sourcePage, imageMap);
		const iframe = await createCaptureIframe(html);

		try {
			const doc = iframe.contentDocument;
			const win = iframe.contentWindow;
			if (!doc || !win) throw new Error('Capture frame is unavailable.');

			const capturePage = doc.querySelector('.page');
			if (!capturePage) throw new Error('Capture page container missing.');

			// Verify all inlined images decoded cleanly; swap any invalid ones to SVG fallback
			const iframeImgs = Array.from(capturePage.querySelectorAll('.story-media img'));
			await Promise.all(
				iframeImgs.map((img) =>
					waitForImage(img, 4000).then(() => {
						if (!img.naturalWidth) swapMediaToFallback(img);
					})
				)
			);

			if (doc.fonts && doc.fonts.ready) {
				await doc.fonts.ready.catch(() => {});
			}

			classifyCardImages(doc);
			await waitFrame(win);
			balanceTier3InDoc(doc);
			await waitFrame(win);

			const height = Math.ceil(capturePage.scrollHeight);
			iframe.style.height = `${height}px`;
			await waitFrame(win);

			const scale = computeSafeScale(DESKTOP_WIDTH, height);
			const blob = await ms.domToBlob(capturePage, {
				width: DESKTOP_WIDTH,
				height,
				scale,
				backgroundColor: '#faf8f4',
				type: 'image/png',
				timeout: 15000,
			});

			if (!blob || !blob.size) {
				throw new Error('Generated screenshot was empty.');
			}

			const editionKey = window.__PAPER_HN__ && (window.__PAPER_HN__.current || window.__PAPER_HN__.annual);
			const filename = editionKey ? `paper-hn-${editionKey}.png` : 'paper-hn.png';
			downloadBlob(blob, filename);
		} finally {
			iframe.remove();
		}
	}

	window.__paperHnCapture = async function (btn) {
		if (activeCapture) return activeCapture;

		const labelEl = btn ? btn.querySelector('#shot-label') : null;
		const idleText = labelEl ? labelEl.textContent : 'Save front page as image';

		if (btn) btn.disabled = true;
		if (labelEl) labelEl.textContent = 'Saving image…';

		activeCapture = captureFrontPage()
			.then(() => {
				if (labelEl) labelEl.textContent = 'Saved PNG';
				setTimeout(() => {
					if (labelEl) labelEl.textContent = idleText;
				}, 2200);
			})
			.catch((err) => {
				console.error('Paper HN screenshot failed:', err);
				if (labelEl) labelEl.textContent = 'Could not save image';
				setTimeout(() => {
					if (labelEl) labelEl.textContent = idleText;
				}, 3000);
			})
			.finally(() => {
				if (btn) btn.disabled = false;
				activeCapture = null;
			});

		return activeCapture;
	};
})();
