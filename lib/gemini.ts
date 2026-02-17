
import { PhotoboothSettings, AspectRatio, Concept } from "../types";
import { optimizeBase64 } from "./imageUtils";

// --- OPENAI HELPER FUNCTIONS (Still needed on client for pre-processing crop) ---

const prepareOpenAIInput = async (base64Str: string, targetSize: number = 512): Promise<{ image: string, mask: string, cropInfo: { x: number, y: number, w: number, h: number } }> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = targetSize;
      canvas.height = targetSize;
      
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject("No Canvas Context");

      ctx.clearRect(0, 0, targetSize, targetSize);

      const ratio = img.width / img.height;
      let drawW = targetSize;
      let drawH = targetSize;
      let offsetX = 0;
      let offsetY = 0;

      if (img.width > img.height) {
        drawW = targetSize;
        drawH = drawW / ratio;
        offsetY = (targetSize - drawH) / 2;
      } else {
        drawH = targetSize;
        drawW = drawH * ratio;
        offsetX = (targetSize - drawW) / 2;
      }

      ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
      const preparedImage = canvas.toDataURL('image/png');

      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = targetSize;
      maskCanvas.height = targetSize;
      const maskCtx = maskCanvas.getContext('2d');
      if (!maskCtx) return reject("No Mask Context");
      
      maskCtx.clearRect(0, 0, targetSize, targetSize);
      const preparedMask = maskCanvas.toDataURL('image/png');

      resolve({ 
        image: preparedImage, 
        mask: preparedMask,
        cropInfo: { x: offsetX, y: offsetY, w: drawW, h: drawH }
      });
    };
    img.onerror = reject;
    img.src = base64Str;
  });
};

const cropOpenAIResult = async (base64Result: string, cropInfo: { x: number, y: number, w: number, h: number }): Promise<string> => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = cropInfo.w;
      canvas.height = cropInfo.h;
      
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject("No Context");

      ctx.drawImage(
        img, 
        cropInfo.x, cropInfo.y, cropInfo.w, cropInfo.h, 
        0, 0, cropInfo.w, cropInfo.h 
      );

      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = base64Result;
  });
};

// --- MAIN GENERATION LOGIC ---

export const generateAIImage = async (base64Source: string, concept: Concept, outputRatio: AspectRatio = '9:16', forceUltraQuality: boolean = false) => {
  const tStart = performance.now();
  
  try {
    const prompt = concept.prompt;
    const storedSettings = localStorage.getItem('pb_settings');
    let selectedModel = 'gemini-2.5-flash-image';
    let promptMode = 'wrapped'; 

    if (storedSettings) {
      const parsedSettings: PhotoboothSettings = JSON.parse(storedSettings);
      if (parsedSettings.selectedModel) selectedModel = parsedSettings.selectedModel;
      if (parsedSettings.promptMode) promptMode = parsedSettings.promptMode;
    }

    if (forceUltraQuality) {
        // Logic handled on Server, but we set flag locally for debug/intent
        console.log("⚡ FORCE ULTRA QUALITY REQUESTED");
    }

    // --- PREPARE PROMPT ---
    let finalPrompt = prompt;
    if (promptMode === 'wrapped') {
        if (selectedModel.startsWith('gpt')) {
             finalPrompt = `Strictly preserve the exact pose, facial structure, and composition. ${prompt} . Photorealistic, high fidelity, do not crop, do not zoom.`;
        } else {
             // Gemini / Seedream
             finalPrompt = `Edit the provided photo. Rules: Detect ALL people. Preserve identity. Instruction: ${prompt}`;
        }
    }

    // --- OPENAI CLIENT-SIDE PREP (Required for Masking/Cropping logic) ---
    if ((selectedModel === 'gpt-image-1.5' || selectedModel.startsWith('gpt-')) && !forceUltraQuality) {
       const GPT_WORKFLOW_SIZE = 512;
       try {
         const tPrepStart = performance.now();
         const { image: preparedBase64, mask: maskBase64, cropInfo } = await prepareOpenAIInput(base64Source, GPT_WORKFLOW_SIZE);
         console.log(`[TIMING] preprocess_ms: ${(performance.now() - tPrepStart).toFixed(0)}`);
         
         const response = await fetch('/api/image/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
               model: 'gpt-image-1.5',
               prompt: finalPrompt,
               imageBase64: preparedBase64,
               maskBase64: maskBase64,
               size: GPT_WORKFLOW_SIZE 
            })
         });
         
         if (!response.ok) {
            const errData = await response.json();
            throw new Error(errData.error || "OpenAI Generation Failed");
         }
         
         const data = await response.json();
         const rawResult = data.imageBase64;
         const final = await cropOpenAIResult(rawResult, cropInfo);
         console.log(`[TIMING] gemini_ms: ${(performance.now() - tStart).toFixed(0)}`);
         return final;
         
       } catch (err: any) {
         console.warn("OpenAI Failed. Falling back to Gemini 2.5.", err);
         selectedModel = 'gemini-2.5-flash-image';
         // Proceed to Gemini flow below
       }
    }

    // --- GEMINI / SEEDREAM FLOW (SERVER SIDE) ---
    
    // 1. INPUT OPTIMIZATION (CRITICAL for Speed)
    const tOptStart = performance.now();
    // Reduce input size slightly more to ensure fast uplink
    const optimizedBase64 = await optimizeBase64(base64Source, 1024, 0.85);
    console.log(`[TIMING] preprocess_ms: ${(performance.now() - tOptStart).toFixed(0)}`);

    // 2. CALL SERVER API
    const payload = {
        model: selectedModel,
        prompt: finalPrompt,
        imageBase64: optimizedBase64,
        refImageBase64: concept.refImage || null,
        outputRatio: outputRatio,
        forceUltraQuality: forceUltraQuality
    };

    const response = await fetch('/api/image/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || `Server Error ${response.status}`);
    }

    const data = await response.json();
    
    if (!data.imageBase64) {
        throw new Error("Server returned empty image");
    }

    console.log(`[TIMING] gemini_ms: ${(performance.now() - tStart).toFixed(0)}`);
    return data.imageBase64;

  } catch (error: any) {
    console.error("AI Generation Error:", error);
    throw error;
  }
};
