/**
 * Watermark engine main module
 * Coordinate watermark detection, alpha map calculation, and removal operations
 */

import { getEmbeddedAlphaMap } from './embeddedAlphaMaps.js';
import { removeRepeatedWatermarkLayers } from './multiPassRemoval.js';
import { processWatermarkImageData } from './watermarkProcessor.js';
import { interpolateAlphaMap } from './adaptiveDetector.js';
import {
    detectWatermarkConfig,
    calculateWatermarkPosition,
} from './watermarkConfig.js';
export { detectWatermarkConfig, calculateWatermarkPosition } from './watermarkConfig.js';

function createRuntimeCanvas(width, height) {
    if (typeof document === 'undefined') {
        throw new Error('DOM document is unavailable to create HTML5 Canvas');
    }
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new Error(`Invalid image dimensions for canvas: ${width}x${height}`);
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function getCanvasContext2D(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
        throw new Error('Failed to acquire 2D canvas context');
    }
    return ctx;
}

/**
 * Watermark engine class
 * Coordinate watermark detection, alpha map calculation, and removal operations
 */
export class WatermarkEngine {
    constructor() {
        this.alphaMaps = {};
    }

    static async create() {
        return new WatermarkEngine();
    }

    /**
     * Get alpha map from embedded base64 assets based on watermark size
     * @param {number|string} size - Watermark size (48, 96, '36-v2', etc.)
     * @returns {Promise<Float32Array>} Alpha map
     */
    async getAlphaMap(size) {
        if (
            size === '96-20260520' ||
            size === '96-outline-light' ||
            size === '96-outline-dark' ||
            size === '36-v2'
        ) {
            if (this.alphaMaps[size]) return this.alphaMaps[size];
            const alphaMap = getEmbeddedAlphaMap(size);
            if (!alphaMap || alphaMap.length === 0) {
                throw new Error(`Missing or invalid embedded alpha map for variant ${size}`);
            }
            this.alphaMaps[size] = alphaMap;
            return alphaMap;
        }

        // For non-standard watermark size, interpolate from 96x96 alpha map.
        if (size !== 48 && size !== 96) {
            if (this.alphaMaps[size]) return this.alphaMaps[size];
            const alpha96 = await this.getAlphaMap(96);
            const interpolated = interpolateAlphaMap(alpha96, 96, size);
            this.alphaMaps[size] = interpolated;
            return interpolated;
        }

        if (this.alphaMaps[size]) {
            return this.alphaMaps[size];
        }

        const alphaMap = getEmbeddedAlphaMap(size);
        if (!alphaMap || alphaMap.length === 0) {
            throw new Error(`Missing or invalid embedded alpha map for size ${size}`);
        }

        this.alphaMaps[size] = alphaMap;
        return alphaMap;
    }

    /**
     * Remove watermark from image using standard DOM HTMLCanvasElement
     * @param {HTMLImageElement|HTMLCanvasElement} image - Input image
     * @returns {Promise<HTMLCanvasElement>} Processed DOM canvas
     */
    async removeWatermarkFromImage(image, options = {}) {
        const now = () => {
            if (typeof globalThis.performance?.now === 'function') {
                return globalThis.performance.now();
            }
            return Date.now();
        };

        const width = ('naturalWidth' in image && image.naturalWidth) ? image.naturalWidth : image.width;
        const height = ('naturalHeight' in image && image.naturalHeight) ? image.naturalHeight : image.height;
        const canvas = createRuntimeCanvas(width, height);

        try {
            const ctx = getCanvasContext2D(canvas);
            const drawStartedAt = now();
            ctx.drawImage(image, 0, 0, width, height);
            const drawMs = now() - drawStartedAt;

            const readStartedAt = now();
            const originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const getImageDataMs = now() - readStartedAt;

            const alpha48 = await this.getAlphaMap(48);
            const alpha96 = await this.getAlphaMap(96);
            const alpha96NewMargin = await this.getAlphaMap('96-20260520');
            const alpha96OutlineLight = await this.getAlphaMap('96-outline-light');
            const alpha96OutlineDark = await this.getAlphaMap('96-outline-dark');
            await this.getAlphaMap('36-v2');

            const processingStartedAt = now();
            const result = processWatermarkImageData(originalImageData, {
                alpha48,
                alpha96,
                alpha96Variants: {
                    '20260520': alpha96NewMargin,
                    'outline-light': alpha96OutlineLight,
                    'outline-dark': alpha96OutlineDark
                },
                adaptiveMode: options.adaptiveMode,
                debugTimings: options.debugTimings === true,
                getAlphaMap: (size) => this.alphaMaps[size] || interpolateAlphaMap(alpha96, 96, size)
            });
            const processWatermarkImageDataMs = now() - processingStartedAt;

            if (
                result?.meta?.decisionTier === 'runtime-failure' ||
                result?.meta?.source === 'top-n-runtime-failure'
            ) {
                throw new Error('Watermark removal engine encountered a candidate runtime failure');
            }

            if (!result?.imageData) {
                throw new Error('Watermark removal engine produced no output pixel buffer');
            }

            const writeStartedAt = now();
            ctx.putImageData(result.imageData, 0, 0);
            const putImageDataMs = now() - writeStartedAt;

            const srcPixels = originalImageData.data;
            const dstPixels = result.imageData.data;
            let modifiedPixels = 0;
            for (let i = 0; i < dstPixels.length; i += 4) {
                if (
                    srcPixels[i] !== dstPixels[i] ||
                    srcPixels[i + 1] !== dstPixels[i + 1] ||
                    srcPixels[i + 2] !== dstPixels[i + 2] ||
                    srcPixels[i + 3] !== dstPixels[i + 3]
                ) {
                    modifiedPixels++;
                }
            }

            canvas.__watermarkMeta = result.meta;
            canvas.__watermarkModifiedPixels = modifiedPixels;
            canvas.__watermarkMaskLoaded = true;
            canvas.__watermarkTiming = {
                drawMs,
                getImageDataMs,
                processWatermarkImageDataMs,
                putImageDataMs,
                processor: result.debugTimings ?? null
            };

            return canvas;
        } catch (error) {
            canvas.width = 0;
            canvas.height = 0;
            throw error;
        }
    }

    /**
     * Get watermark information (for display)
     * @param {number} imageWidth - Image width
     * @param {number} imageHeight - Image height
     * @returns {Object} Watermark information {size, position, config}
     */
    getWatermarkInfo(imageWidth, imageHeight) {
        const config = detectWatermarkConfig(imageWidth, imageHeight);
        const position = calculateWatermarkPosition(imageWidth, imageHeight, config);

        return {
            size: config.logoSize,
            position: position,
            config: config
        };
    }
}

export { removeRepeatedWatermarkLayers } from './multiPassRemoval.js';
