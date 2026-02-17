
import { assertImageModel, isValidImageModel, sanitizeLog } from '../../lib/guards.js';
import { generateArkImage } from '../../lib/ark.js';
import { Buffer } from 'node:buffer';
import OpenAI, { toFile } from 'openai';
import { GoogleGenAI } from "@google/genai";

export const config = {
  maxDuration: 60,
};

// Helper: Detect People Count (Server Side)
const detectPeopleCount = async (ai: GoogleGenAI, base64Data: string, mimeType: string): Promise<number> => {
  try {
    const result = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: {
        parts: [
          { inlineData: { data: base64Data, mimeType } },
          { text: "How many humans are visible in this image? Return strictly just the integer number. If unsure or 0, return 1." }
        ]
      }
    });
    const text = result.text;
    if (text) {
        const num = parseInt(text.trim());
        return isNaN(num) ? 1 : num;
    }
    return 1;
  } catch (e) {
    console.warn("Detection failed, defaulting to 1 person", e);
    return 1;
  }
};

export default async function handler(req: any, res: any) {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { prompt, imageBase64, refImageBase64, model, maskBase64, size, outputRatio, forceUltraQuality } = req.body;
    
    // 1. DEFAULT MODEL
    let selectedModel = model || process.env.IMAGE_MODEL || 'gemini-2.5-flash-image';
    
    console.log(`[API Image] Request Model: ${selectedModel} | Ultra: ${forceUltraQuality}`);

    // --- A. GEMINI FLOW (SERVER SIDE) ---
    if (selectedModel.startsWith('gemini-') || selectedModel === 'auto') {
        const apiKey = process.env.API_KEY;
        if (!apiKey) throw new Error("Server Config Error: API_KEY is missing");

        const ai = new GoogleGenAI({ apiKey });
        
        // Clean Base64
        const cleanBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
        const mimeType = 'image/jpeg';

        // Auto Detection Logic (Moved from Client)
        if (selectedModel === 'auto' && !forceUltraQuality) {
            console.log("[API Image] Auto Mode: Detecting...");
            const personCount = await detectPeopleCount(ai, cleanBase64, mimeType);
            selectedModel = personCount > 1 ? 'gemini-3-pro-image-preview' : 'gemini-2.5-flash-image';
            console.log(`[API Image] Auto Result: ${personCount} people -> ${selectedModel}`);
        } else if (forceUltraQuality) {
            selectedModel = 'gemini-3-pro-image-preview';
        }

        // Aspect Ratio Mapping
        let apiAspectRatio = '9:16';
        if (outputRatio === '16:9') apiAspectRatio = '16:9';
        else if (outputRatio === '9:16') apiAspectRatio = '9:16';
        else if (outputRatio === '3:2') apiAspectRatio = '4:3'; // Gemini uses 4:3 for photo landscape
        else if (outputRatio === '2:3') apiAspectRatio = '3:4'; // Gemini uses 3:4 for photo portrait

        const imageConfig: any = { aspectRatio: apiAspectRatio };
        if (forceUltraQuality || selectedModel === 'gemini-3-pro-image-preview') {
            imageConfig.imageSize = '1K';
        }

        // Prepare Prompt & Parts
        // Note: 'prompt' from client already contains "Edit the photo..." instructions usually, 
        // but we can enforce strictness here if needed.
        const parts: any[] = [
            { inlineData: { data: cleanBase64, mimeType: mimeType } } 
        ];

        let finalPrompt = prompt;
        // Check if client sent raw prompt or pre-wrapped. 
        // We assume client sends the final text to be safe, but we can append reference instruction.

        if (refImageBase64 && refImageBase64.trim() !== '') {
            const refClean = refImageBase64.includes(',') ? refImageBase64.split(',')[1] : refImageBase64;
            parts.push({ inlineData: { data: refClean, mimeType: 'image/png' } });
            finalPrompt += `\n\n[IMPORTANT]: The SECOND image provided is a VISUAL REFERENCE for the style, background, or clothing. Combine the person from the FIRST image with the style/aesthetics of the SECOND image.`;
        }

        parts.push({ text: finalPrompt });

        console.log(`[API Image] Executing Gemini: ${selectedModel}`);
        
        try {
            const result = await ai.models.generateContent({
                model: selectedModel,
                contents: { parts: parts },
                config: { imageConfig: imageConfig }
            });

            if (result.candidates && result.candidates[0].content.parts) {
                for (const part of result.candidates[0].content.parts) {
                    if (part.inlineData) {
                        return res.status(200).json({
                            imageBase64: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
                            provider: 'gemini',
                            model: selectedModel
                        });
                    }
                }
            }
            throw new Error("Gemini returned no image data");
        } catch (geminiErr: any) {
            console.error("[API Image] Gemini Error:", geminiErr);
            // Fallback strategy could go here
            throw geminiErr;
        }
    }

    // --- B. SEEDREAM (BYTEPLUS) ---
    if (selectedModel.startsWith('seedream-')) {
        const imageUrls = [];
        if (imageBase64) imageUrls.push(imageBase64);
        if (refImageBase64) imageUrls.push(refImageBase64);

        const resultUrl = await generateArkImage({
            model: selectedModel,
            prompt: prompt,
            image_urls: imageUrls
        });

        // Download & Convert to Base64 for Client consistency
        const imgRes = await fetch(resultUrl);
        const imgBuffer = await imgRes.arrayBuffer();
        const base64Output = Buffer.from(imgBuffer).toString('base64');
        
        return res.status(200).json({ 
            imageBase64: `data:image/png;base64,${base64Output}`,
            provider: 'seedream'
        });
    }

    // --- C. OPENAI (GPT-IMAGE) ---
    if (selectedModel.startsWith('gpt-')) {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) throw new Error("OPENAI_API_KEY missing");
        
        const openai = new OpenAI({ apiKey });
        const toBuffer = (b64: string) => Buffer.from(b64.includes(',') ? b64.split(',')[1] : b64, 'base64');
        
        const imageBuffer = toBuffer(imageBase64);
        const maskBuffer = maskBase64 ? toBuffer(maskBase64) : undefined;
        let openaiSize: "512x512" | "1024x1024" = "512x512";
        if (size === 1024 || size === '1024') openaiSize = "1024x1024";

        const response = await openai.images.edit({
            model: 'dall-e-2', 
            image: await toFile(imageBuffer, 'image.png', { type: 'image/png' }),
            mask: maskBuffer ? await toFile(maskBuffer, 'mask.png', { type: 'image/png' }) : undefined,
            prompt: prompt,
            n: 1,
            size: openaiSize,
            response_format: 'b64_json' 
        });

        if (!response.data || !response.data[0]) {
             throw new Error("OpenAI No Data Returned");
        }

        const outputBase64 = response.data[0].b64_json;
        if (!outputBase64) throw new Error("OpenAI No Data (Base64 empty)");

        return res.status(200).json({ 
            imageBase64: `data:image/png;base64,${outputBase64}`,
            provider: 'openai'
        });
    }

    return res.status(400).json({ error: "Unsupported image model" });

  } catch (error: any) {
    console.error("[API Image] Error:", error.message);
    const status = error.message.includes('Upstream') ? 502 : 500;
    return res.status(status).json({ error: error.message });
  }
}
