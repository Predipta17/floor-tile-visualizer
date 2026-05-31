/**
 * Floor Tile Visualizer — Frontend Logic
 *
 * Handles:
 *  • Drag-and-drop / click image uploads with preview
 *  • Calling /api/segment to get the AI floor mask
 *  • Canvas-based mask editor (paint / erase / reset)
 *  • Calling /api/apply to generate the final composite
 *  • Before / after comparison slider
 *  • Download
 */

// ====================================================================
// DOM refs
// ====================================================================

const $ = (sel) => document.querySelector(sel);

const hallZone      = $("#hall-upload-zone");
const tileZone      = $("#tile-upload-zone");
const hallInput     = $("#hall-input");
const tileInput     = $("#tile-input");
const hallRemove    = $("#hall-remove");
const tileRemove    = $("#tile-remove");

const patternSelect = $("#pattern-select");
const scaleSlider   = $("#scale-slider");
const scaleValue    = $("#scale-value");

const detectBtn     = $("#detect-btn");
const applyBtn      = $("#apply-btn");
const downloadBtn   = $("#download-btn");

const editorSection = $("#editor-section");
const editorWrap    = $("#editor-canvas-wrap");
const editorCanvas  = $("#editor-canvas");
const toolPaint     = $("#tool-paint");
const toolErase     = $("#tool-erase");
const toolReset     = $("#tool-reset");
const brushSlider   = $("#brush-slider");
const brushValue    = $("#brush-value");

const resultSection = $("#result-section");
const resultImg     = $("#result-img");
const originalImg   = $("#original-img");
const compBefore    = $("#comparison-before");
const compHandle    = $("#comparison-handle");
const compContainer = $("#comparison-container");

const loadingOverlay = $("#loading-overlay");
const loadingText    = $("#loading-text");
const toastEl        = $("#toast");

// ====================================================================
// State
// ====================================================================

let hallFile  = null;   // File object
let tileFile  = null;
let hallUrl   = null;   // Object URL for preview
let tileUrl   = null;

let maskB64Original = null;   // base64 PNG from the server
let maskImage       = null;   // HTMLImageElement of the mask (for reset)

// Canvas / editor state
const ctx = editorCanvas.getContext("2d");
let maskCanvas, maskCtx;        // off-screen mask layer
let colorCanvas, colorCtx;      // off-screen tinting layer
let hallImageEl = null;         // HTMLImageElement of hall image at full res
let brushMode  = "paint";       // "paint" | "erase"
let isDrawing  = false;
let lastPos    = null;

// Result blob URL for download
let resultBlobUrl = null;

// ====================================================================
// Helpers
// ====================================================================

function showLoading(msg = "Processing…") {
    loadingText.textContent = msg;
    loadingOverlay.classList.add("active");
}
function hideLoading() { loadingOverlay.classList.remove("active"); }

function showToast(msg, type = "error", duration = 4000) {
    toastEl.textContent = msg;
    toastEl.className = `toast ${type} visible`;
    clearTimeout(toastEl._timer);
    toastEl._timer = setTimeout(() => toastEl.classList.remove("visible"), duration);
}

function updateDetectBtn() {
    detectBtn.disabled = !(hallFile && tileFile);
}

// ====================================================================
// Upload handling
// ====================================================================

function setupZone(zone, input, removeBtn, setFile) {
    // Click → open file picker
    zone.addEventListener("click", (e) => {
        if (e.target === removeBtn || removeBtn.contains(e.target)) return;
        input.click();
    });

    // Drag events
    zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("dragover"); });
    zone.addEventListener("dragleave", ()  => { zone.classList.remove("dragover"); });
    zone.addEventListener("drop", (e) => {
        e.preventDefault();
        zone.classList.remove("dragover");
        const file = e.dataTransfer.files[0];
        if (file && file.type.startsWith("image/")) setFile(file);
    });

    // File input change
    input.addEventListener("change", () => {
        if (input.files[0]) setFile(input.files[0]);
    });

    // Remove button
    removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        clearZone(zone);
        if (zone === hallZone)  { hallFile = null; URL.revokeObjectURL(hallUrl); hallUrl = null; }
        if (zone === tileZone)  { tileFile = null; URL.revokeObjectURL(tileUrl); tileUrl = null; }
        updateDetectBtn();
    });
}

function showPreview(zone, file) {
    const url = URL.createObjectURL(file);
    // Remove placeholder elements
    zone.querySelectorAll(".upload-zone__icon, .upload-zone__label, .upload-zone__hint")
        .forEach((el) => (el.style.display = "none"));

    let img = zone.querySelector(".upload-zone__preview");
    if (!img) {
        img = document.createElement("img");
        img.className = "upload-zone__preview";
        zone.appendChild(img);
    }
    img.src = url;
    zone.classList.add("has-file");
    return url;
}

function clearZone(zone) {
    zone.classList.remove("has-file");
    const img = zone.querySelector(".upload-zone__preview");
    if (img) img.remove();
    zone.querySelectorAll(".upload-zone__icon, .upload-zone__label, .upload-zone__hint")
        .forEach((el) => (el.style.display = ""));
}

setupZone(hallZone, hallInput, hallRemove, (file) => {
    hallFile = file;
    if (hallUrl) URL.revokeObjectURL(hallUrl);
    hallUrl = showPreview(hallZone, file);
    updateDetectBtn();
});

setupZone(tileZone, tileInput, tileRemove, (file) => {
    tileFile = file;
    if (tileUrl) URL.revokeObjectURL(tileUrl);
    tileUrl = showPreview(tileZone, file);
    updateDetectBtn();
});

// ====================================================================
// Scale slider
// ====================================================================

scaleSlider.addEventListener("input", () => {
    scaleValue.textContent = `${parseFloat(scaleSlider.value).toFixed(1)}×`;
});

brushSlider.addEventListener("input", () => {
    brushValue.textContent = brushSlider.value;
});

// ====================================================================
// Detect floor (Step 2 → Step 3)
// ====================================================================

detectBtn.addEventListener("click", async () => {
    if (!hallFile) return;

    showLoading("Detecting floor — this may take 10-30 s on first run…");

    try {
        const fd = new FormData();
        fd.append("hall_image", hallFile);

        const res = await fetch("/api/segment", { method: "POST", body: fd });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.detail || `Server error ${res.status}`);
        }

        const data = await res.json();
        maskB64Original = data.mask;

        // Build mask image
        await initEditor(data.width, data.height);

        editorSection.classList.add("visible");
        editorSection.scrollIntoView({ behavior: "smooth", block: "start" });
        showToast("Floor detected! Refine the mask if needed, then apply.", "success");
    } catch (err) {
        showToast(err.message);
    } finally {
        hideLoading();
    }
});

// ====================================================================
// Mask editor
// ====================================================================

async function initEditor(imgW, imgH) {
    // Load hall image at full resolution into an HTMLImageElement
    hallImageEl = await loadImage(hallUrl);

    // Use the actual image dimensions for the canvas
    const w = hallImageEl.naturalWidth;
    const h = hallImageEl.naturalHeight;

    editorCanvas.width  = w;
    editorCanvas.height = h;

    // Off-screen mask canvas
    if (!maskCanvas) {
        maskCanvas = document.createElement("canvas");
        maskCtx    = maskCanvas.getContext("2d");
    }
    maskCanvas.width  = w;
    maskCanvas.height = h;

    // Off-screen colour tinting canvas
    if (!colorCanvas) {
        colorCanvas = document.createElement("canvas");
        colorCtx    = colorCanvas.getContext("2d");
    }
    colorCanvas.width  = w;
    colorCanvas.height = h;

    // Draw the AI mask onto the mask canvas
    maskImage = await loadImage("data:image/png;base64," + maskB64Original);
    maskCtx.clearRect(0, 0, w, h);
    maskCtx.drawImage(maskImage, 0, 0, w, h);

    renderComposite();
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload  = () => resolve(img);
        img.onerror = () => reject(new Error("Failed to load image"));
        img.src = src;
    });
}

function renderComposite() {
    const w = editorCanvas.width;
    const h = editorCanvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(hallImageEl, 0, 0, w, h);

    // Tint the mask
    colorCtx.clearRect(0, 0, w, h);
    colorCtx.drawImage(maskCanvas, 0, 0);
    colorCtx.globalCompositeOperation = "source-in";
    colorCtx.fillStyle = "rgba(99, 102, 241, 1)";
    colorCtx.fillRect(0, 0, w, h);
    colorCtx.globalCompositeOperation = "source-over";

    ctx.globalAlpha = 0.38;
    ctx.drawImage(colorCanvas, 0, 0);
    ctx.globalAlpha = 1.0;
}

// --- Drawing ---

function canvasCoords(e) {
    const rect = editorCanvas.getBoundingClientRect();
    const scaleX = editorCanvas.width  / rect.width;
    const scaleY = editorCanvas.height / rect.height;

    let cx, cy;
    if (e.touches && e.touches[0]) {
        cx = (e.touches[0].clientX - rect.left) * scaleX;
        cy = (e.touches[0].clientY - rect.top)  * scaleY;
    } else {
        cx = (e.clientX - rect.left) * scaleX;
        cy = (e.clientY - rect.top)  * scaleY;
    }
    return { x: cx, y: cy };
}

function drawBrush(x, y) {
    const r = parseInt(brushSlider.value, 10) *
              (editorCanvas.width / editorCanvas.getBoundingClientRect().width);

    maskCtx.beginPath();
    maskCtx.arc(x, y, r, 0, Math.PI * 2);
    if (brushMode === "paint") {
        maskCtx.fillStyle = "#fff";
        maskCtx.fill();
    } else {
        maskCtx.save();
        maskCtx.globalCompositeOperation = "destination-out";
        maskCtx.fillStyle = "#fff";
        maskCtx.fill();
        maskCtx.restore();
    }
}

function drawLine(from, to) {
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const steps = Math.max(1, Math.ceil(dist / 4));
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        drawBrush(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    }
}

function onPointerDown(e) {
    e.preventDefault();
    isDrawing = true;
    const pos = canvasCoords(e);
    drawBrush(pos.x, pos.y);
    lastPos = pos;
    renderComposite();
}

function onPointerMove(e) {
    if (!isDrawing) return;
    e.preventDefault();
    const pos = canvasCoords(e);
    drawLine(lastPos, pos);
    lastPos = pos;
    renderComposite();
}

function onPointerUp() {
    isDrawing = false;
    lastPos = null;
}

editorCanvas.addEventListener("mousedown",  onPointerDown);
editorCanvas.addEventListener("mousemove",  onPointerMove);
editorCanvas.addEventListener("mouseup",    onPointerUp);
editorCanvas.addEventListener("mouseleave", onPointerUp);

editorCanvas.addEventListener("touchstart", onPointerDown, { passive: false });
editorCanvas.addEventListener("touchmove",  onPointerMove, { passive: false });
editorCanvas.addEventListener("touchend",   onPointerUp);

// --- Tool buttons ---

toolPaint.addEventListener("click", () => { brushMode = "paint"; toolPaint.classList.add("active"); toolErase.classList.remove("active"); });
toolErase.addEventListener("click", () => { brushMode = "erase"; toolErase.classList.add("active"); toolPaint.classList.remove("active"); });

toolReset.addEventListener("click", () => {
    if (!maskImage) return;
    maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    maskCtx.drawImage(maskImage, 0, 0, maskCanvas.width, maskCanvas.height);
    renderComposite();
});

// ====================================================================
// Apply tile (Step 3 → Step 4)
// ====================================================================

function getMaskBase64() {
    // Binarise the mask canvas: anything with alpha > 0 or brightness > 50% → 255
    const w = maskCanvas.width;
    const h = maskCanvas.height;
    const data = maskCtx.getImageData(0, 0, w, h);
    const px = data.data;

    // Create a clean black/white canvas
    const binCanvas = document.createElement("canvas");
    binCanvas.width  = w;
    binCanvas.height = h;
    const binCtx = binCanvas.getContext("2d");
    const binData = binCtx.createImageData(w, h);
    const out = binData.data;

    for (let i = 0; i < px.length; i += 4) {
        const bright = (px[i] + px[i + 1] + px[i + 2]) / 3;
        const val = (px[i + 3] > 50 && bright > 50) ? 255 : 0;
        out[i]     = val;
        out[i + 1] = val;
        out[i + 2] = val;
        out[i + 3] = 255;
    }

    binCtx.putImageData(binData, 0, 0);

    // Return pure base64 (no data-url prefix)
    return binCanvas.toDataURL("image/png").split(",")[1];
}

applyBtn.addEventListener("click", async () => {
    if (!hallFile || !tileFile) return;

    showLoading("Applying tile with perspective mapping & blending…");

    try {
        const fd = new FormData();
        fd.append("hall_image",  hallFile);
        fd.append("tile_image",  tileFile);
        fd.append("mask",        getMaskBase64());
        fd.append("pattern",     patternSelect.value);
        fd.append("tile_scale",  scaleSlider.value);

        const res = await fetch("/api/apply", { method: "POST", body: fd });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.detail || `Server error ${res.status}`);
        }

        const blob = await res.blob();
        if (resultBlobUrl) URL.revokeObjectURL(resultBlobUrl);
        resultBlobUrl = URL.createObjectURL(blob);

        // Show comparison
        resultImg.src   = resultBlobUrl;
        originalImg.src = hallUrl;

        resultSection.classList.add("visible");
        initComparison();
        resultSection.scrollIntoView({ behavior: "smooth", block: "start" });

        showToast("Tile applied successfully!", "success");
    } catch (err) {
        showToast(err.message);
    } finally {
        hideLoading();
    }
});

// ====================================================================
// Comparison slider
// ====================================================================

function initComparison() {
    // Wait for images to load
    const ready = () => {
        setSliderPos(50);
    };

    let loaded = 0;
    const check = () => { loaded++; if (loaded >= 2) ready(); };
    if (resultImg.complete)   check(); else resultImg.onload   = check;
    if (originalImg.complete) check(); else originalImg.onload  = check;
}

function setSliderPos(pct) {
    pct = Math.max(0, Math.min(100, pct));
    compBefore.style.width = pct + "%";
    compHandle.style.left  = pct + "%";

    // Keep the "before" image the same visual width as the container
    const containerWidth = compContainer.offsetWidth;
    originalImg.style.width = containerWidth + "px";
}

let isDragging = false;

function startDrag(e) {
    isDragging = true;
    e.preventDefault();
    moveDrag(e);
}

function moveDrag(e) {
    if (!isDragging) return;
    const rect = compContainer.getBoundingClientRect();
    let clientX = e.clientX ?? (e.touches && e.touches[0]?.clientX);
    if (clientX == null) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSliderPos(pct);
}

function endDrag() { isDragging = false; }

compHandle.addEventListener("mousedown",  startDrag);
compContainer.addEventListener("mousemove", moveDrag);
document.addEventListener("mouseup",       endDrag);

compHandle.addEventListener("touchstart", startDrag, { passive: false });
compContainer.addEventListener("touchmove", moveDrag, { passive: false });
document.addEventListener("touchend",      endDrag);

// Also allow click anywhere on the container
compContainer.addEventListener("click", (e) => {
    const rect = compContainer.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    setSliderPos(pct);
});

// Recalculate on resize
window.addEventListener("resize", () => {
    if (resultSection.classList.contains("visible")) {
        const pct = parseFloat(compBefore.style.width) || 50;
        setSliderPos(pct);
    }
});

// ====================================================================
// Download
// ====================================================================

downloadBtn.addEventListener("click", () => {
    if (!resultBlobUrl) return;
    const a = document.createElement("a");
    a.href = resultBlobUrl;
    a.download = "floor_tile_result.png";
    document.body.appendChild(a);
    a.click();
    a.remove();
});
