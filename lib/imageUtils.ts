
import { OverlayCache } from './overlayCache';

/**
 * Mengubah URL Google Drive biasa menjadi Direct Link yang ramah CDN (lh3).
 */
export const getGoogleDriveDirectLink = (url: string | null): string => {
  if (!url) return '';
  if (url.startsWith('data:')) return url; 

  const match = url.match(/id=([a-zA-Z0-9_-]+)/) || url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  
  if (match && match[1]) {
    return `https://lh3.googleusercontent.com/d/${match[1]}`;
  }
  
  return url;
};

/**
 * OPTIMASI GAMBAR (RESIZE & COMPRESS)
 * Mengubah input besar (PNG/Raw) menjadi JPEG ringan (max 1024px, q=0.85).
 * Ini mempercepat upload ke Gemini drastis.
 */
export const optimizeBase64 = async (base64Str: string, maxWidth = 1024, quality = 0.85): Promise<string> => {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            let width = img.width;
            let height = img.height;

            if (width > height) {
                if (width > maxWidth) {
                    height = Math.round((height *= maxWidth / width));
                    width = maxWidth;
                }
            } else {
                if (height > maxWidth) {
                    width = Math.round((width *= maxWidth / height));
                    height = maxWidth;
                }
            }

            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                reject(new Error("Canvas context failed"));
                return;
            }

            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);

            const optimizedData = canvas.toDataURL('image/jpeg', quality);
            resolve(optimizedData);
        };
        img.onerror = (e) => reject(e);
        img.src = base64Str;
    });
};

export const applyOverlay = async (
    base64AI: string, 
    overlayUrl: string | null, 
    targetWidth: number, 
    targetHeight: number
  ): Promise<string> => {
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error("Canvas context unavailable");
  
    const loadBaseImg = (src: string): Promise<HTMLImageElement> => {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Base image load error"));
        img.src = src;
      });
    };
  
    try {
      const baseImg = await loadBaseImg(base64AI);
      
      const scale = Math.max(targetWidth / baseImg.width, targetHeight / baseImg.height);
      const x = (targetWidth / 2) - (baseImg.width / 2) * scale;
      const y = (targetHeight / 2) - (baseImg.height / 2) * scale;
      
      ctx.drawImage(baseImg, x, y, baseImg.width * scale, baseImg.height * scale);
  
      if (overlayUrl && overlayUrl.trim() !== '') {
          try {
             // Menggunakan Cache Memory (Instant)
             const cachedOverlay = await OverlayCache.preloadOverlay(overlayUrl);
             
             if (cachedOverlay) {
                 ctx.drawImage(cachedOverlay, 0, 0, targetWidth, targetHeight);
             }
          } catch (e) {
             console.warn("Failed to apply overlay from cache:", e);
          }
      }

      return canvas.toDataURL('image/jpeg', 0.92);
    } catch (err) {
      console.error("Canvas composition error:", err);
      return base64AI;
    }
  };
