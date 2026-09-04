import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const DEFAULT_GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";

const currentFileName = typeof __filename === "string"
  ? __filename
  : typeof import.meta !== "undefined" && import.meta.url
    ? fileURLToPath(import.meta.url)
    : path.join(process.cwd(), "server.ts");
const currentDirName = path.dirname(currentFileName);

const app = express();
const PORT = 3000;

app.use(express.json());

// Lazy GoogleGenAI client getter
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'shadowspeak-ai',
      },
    },
  });
}

// Helper to parse JSON from AI output even with markdown blocks, think tags, or minor syntax glitches
function extractJsonFromText(rawText: string): any {
  if (!rawText || !rawText.trim()) throw new Error('Empty response from AI');

  // Strip reasoning blocks like <think>...</think> (e.g. DeepSeek R1 / Qwen models on Groq)
  let text = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Extract from markdown code fences if present
  if (text.includes('```')) {
    const match = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (match && match[1]) {
      text = match[1].trim();
    } else {
      text = text.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    }
  }

  try {
    return JSON.parse(text);
  } catch (initialErr) {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidate = text.substring(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch (innerErr) {
        const fixed = candidate
          .replace(/,\s*([}\]])/g, '$1')
          .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
        return JSON.parse(fixed);
      }
    }

    const firstBracket = text.indexOf('[');
    const lastBracket = text.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      const candidate = text.substring(firstBracket, lastBracket + 1);
      try {
        return JSON.parse(candidate);
      } catch (innerErr) {
        const fixed = candidate.replace(/,\s*([}\]])/g, '$1');
        return JSON.parse(fixed);
      }
    }

    throw new Error(`Failed to parse valid JSON: ${initialErr instanceof Error ? initialErr.message : String(initialErr)}`);
  }
}

async function callGroqChatOnServer(
  groqKey: string,
  modelId: string,
  messages: Array<{ role: string; content: string }>,
  temperature: number = 0.6
): Promise<any> {
  const model = modelId || DEFAULT_GROQ_MODEL;
  const isReasoning = model.toLowerCase().includes('deepseek') || model.toLowerCase().includes('r1') || model.toLowerCase().includes('qwen') || model.toLowerCase().includes('gpt-oss');

  const requestPayload: any = {
    model,
    messages,
    temperature,
    max_tokens: 2048,
  };

  if (!isReasoning) {
    requestPayload.response_format = { type: 'json_object' };
  } else {
    requestPayload.reasoning_format = 'hidden';
    if (model.toLowerCase().includes('gpt-oss')) {
      requestPayload.reasoning_effort = 'low';
    } else if (model.toLowerCase().includes('qwen3')) {
      requestPayload.reasoning_effort = 'none';
    }
  }

  console.log('[Groq request]', JSON.stringify(requestPayload, null, 2));

  let res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${groqKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(requestPayload),
  });

  // If 400 error (such as json_validate_failed), automatically retry cleanly without response_format constraint
  if (!res.ok && res.status === 400 && requestPayload.response_format) {
    console.warn('Groq server json_object validation failed, retrying without strict json_object constraint...');
    delete requestPayload.response_format;
    console.log('[Groq retry request]', JSON.stringify(requestPayload, null, 2));
    res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestPayload),
    });
  }

  if (!res.ok) {
    const errText = await res.text();
    console.error('[Groq error response]', errText);
    throw new Error(`Groq API Error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  console.log('[Groq response]', JSON.stringify(data, null, 2));
  const rawContent = data.choices?.[0]?.message?.content;
  if (!rawContent) {
    throw new Error('Groq returned empty response content.');
  }

  return extractJsonFromText(rawContent);
}

// 1. Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    hasElevenLabsKey: !!process.env.ELEVENLABS_API_KEY,
    hasGroqKey: !!process.env.GROQ_API_KEY,
  });
});

// 2. Predict Responses endpoint using Gemini or Groq AI models
app.post("/api/predict-responses", async (req, res) => {
  try {
    const { transcript, userProfile, currentSpeakers, count = 4, aiModelConfig, conversationHistory } = req.body;

    const provider = aiModelConfig?.provider || 'gemini';
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers['x-groq-key'] as string);

    const targetLanguage = userProfile?.language || 'English';

    const profileText = userProfile ? `
  User Name: ${userProfile.name || 'Alex'}
  Target Language: ${targetLanguage}
  Communication Context: Person with speech difficulties; communicates using supportive conversation tools.
  Caregiver / Listener Context: ${userProfile.caregiverContext || 'Family member or friend'}
  Preferred Tone: ${userProfile.tone || 'Warm & Natural'}
  Key Relationships: ${userProfile.relationships || 'Family, healthcare providers, friends'}
  ${userProfile.conditionNotes ? `Condition Notes: ${userProfile.conditionNotes}` : ''}
  ${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ''}
  ${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Communication Style Traits: ${userProfile.communicationStyleTraits.join(', ')}` : ''}
  ` : `
  User Name: Alex
  Target Language: English
  Communication Context: Person with speech difficulties; communicates using supportive conversation tools.
  Caregiver / Listener Context: Family member or friend
  Preferred Tone: Warm & Natural
  Key Relationships: Family, healthcare providers, friends`;

    const historyText = Array.isArray(conversationHistory) && conversationHistory.length > 0
      ? conversationHistory.slice(-4).map((entry: any) => {
          return `- [${entry.timestamp || 'Recent'}] "${entry.text}"`;
        }).join('\n')
      : '';

    const prompt = `Context:
User Profile & Preferences:
${profileText}

Memory:
${historyText || '- None'}

Latest input: "${transcript || 'Do you want some water?'}"

${targetLanguage === 'Hindi'
  ? 'Language Requirement: Generate responses in Hindi using Devanagari script.'
  : targetLanguage === 'Hinglish'
    ? 'Language Requirement: Generate conversational Hinglish using Devanagari script.'
    : 'Language Requirement: Generate responses in clear, natural English.'}

Task:
Generate exactly ${count} distinct, natural, human-sounding response options that the user can select with 1 tap or eye-gaze.
Each option must be deeply relevant to the incoming dialogue and contextually aware of the recent conversation memory above.

Requirements:
1. Include at least 1 explicit negative/refusal.
2. Mix Affirmation, Refusal, Alternative, Question, and Energy/Rest where relevant.
3. Each text must be 8-14 words; each tag must be under 3 words.
4. Do not generate details in this call. Details are fetched separately when the user opens a response.

Return only valid JSON: {"responses":[{"id":"p1","text":"...","tag":"..."}]}`;

    const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

    const resolvedGroqModel = (modelId && modelId.startsWith('llama')) ? modelId : (provider === 'groq' ? (modelId && modelId.startsWith('gemini') ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

    // 2A. Groq AI Handler
    if (provider === 'groq' || modelId.startsWith('llama') || (!hasGeminiKey && hasGroqKey)) {
      const groqKey = userGroqKey || process.env.GROQ_API_KEY;

      if (!groqKey) {
        console.warn("Groq API Key missing. Checking Gemini key fallback...");
        if (!hasGeminiKey) {
          return res.json({ responses: generateFallbackResponses(transcript, targetLanguage) });
        }
      } else {
        try {
          const systemMsg = `You are the AAC prediction engine for "Shadow Speak AI". Output strictly valid JSON object matching this schema:
{
  "responses": [
    { "id": "p1", "text": "Exact short sentence to speak", "tag": "Short Label" }
  ]
}`;
          const userMsg = `${prompt}\n\nIMPORTANT: Output valid JSON object with the "responses" key containing an array of response options.`;

          const parsed = await callGroqChatOnServer(
            groqKey,
            resolvedGroqModel,
            [
              { role: "system", content: systemMsg },
              { role: "user", content: userMsg }
            ],
            0.6
          );

          if (parsed && parsed.responses && Array.isArray(parsed.responses) && parsed.responses.length > 0) {
            const responsesWithIds = parsed.responses.map((item: any, idx: number) => ({
              id: item.id || `groq-${Date.now()}-${idx}`,
              text: item.text,
              tag: item.tag || "Suggested",
            }));
            return res.json({ responses: responsesWithIds, providerUsed: 'groq', modelUsed: modelId });
          }
        } catch (groqErr) {
          console.error("Groq API call error on server:", groqErr);
        }
      }
    }

    // 2B. Google Gemini Handler (Default / Fallback)
    const ai = getGeminiClient();

    if (!ai) {
      console.warn("GEMINI_API_KEY missing, using fallback rule-based predictions");
      return res.json({
        responses: generateFallbackResponses(transcript)
      });
    }

    const geminiModel = modelId && modelId.startsWith('gemini') ? modelId : DEFAULT_GEMINI_MODEL;

    const response = await ai.models.generateContent({
      model: geminiModel,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            responses: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  text: { type: Type.STRING },
                  tag: { type: Type.STRING },
                },
                required: ["text", "tag"],
              },
            },
          },
          required: ["responses"],
        },
      },
    });

    const jsonText = response.text;
    if (jsonText) {
      const parsed = JSON.parse(jsonText);
      const responsesWithIds = (parsed.responses || []).map((item: any, idx: number) => ({
        id: item.id || `opt-${Date.now()}-${idx}`,
        text: item.text,
        tag: item.tag || "Suggested",
      }));
      return res.json({ responses: responsesWithIds, providerUsed: 'gemini', modelUsed: geminiModel });
    }

    throw new Error("No response generated");
  } catch (err: any) {
    console.error("Error generating predictions:", err);
    const fallbackLang = req.body?.userProfile?.language || 'English';
    return res.json({
      responses: generateFallbackResponses(req.body?.transcript, fallbackLang)
    });
  }
});

// 2C. Expand Response / Detailed Options endpoint
app.post("/api/expand-response", async (req, res) => {
  try {
    const { responseText, tag, transcript, userProfile, aiModelConfig } = req.body;
    const targetLanguage = userProfile?.language || 'English';
    const provider = aiModelConfig?.provider || 'gemini';
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers['x-groq-key'] as string);

    let languageInstruction = '';
    if (targetLanguage === 'Hindi') {
      languageInstruction = 'Generate ALL expanded option texts and labels strictly in HINDI using DEVANAGARI SCRIPT (देवनागरी लिपि).';
    } else if (targetLanguage === 'Hinglish') {
      languageInstruction = 'Generate ALL expanded option texts and labels strictly in HINGLISH using DEVANAGARI SCRIPT (देवनागरी लिपि).';
    } else {
      languageInstruction = 'Generate expanded option texts in natural English.';
    }

    const isNegative = /\b(no|not|don't|dont|disagree|refuse|boundary|stop|unwell|frustrated|hate|never|neither|can't|cannot|won't|wont|bad|skip|pass)\b|नहीं|ना|मना|अस्वीकृति|असहमति|डिसअग्री|रिफ्यूजल/i.test(`${responseText} ${tag}`);
    const isQuestion = /\?|\b(what|how|why|when|where|who|which|could you|can you|repeat|clarify)\b|क्या|कहाँ|कब|कैसे|कौन|बताओ|पूछ|प्रश्न/i.test(`${responseText} ${tag}`);
    const isEnergy = /\b(tired|rest|energy|sleep|exhausted|quiet|break|nap|pain|lie down|relax|hungry)\b|आराम|थक|नींद|एनर्जी|रेस्ट|विश्राम|शांति/i.test(`${responseText} ${tag}`);

    const profileText = userProfile ? `
User Name: ${userProfile.name || 'Alex'}
Target Language: ${targetLanguage}
Tone: ${userProfile.tone || 'Warm, natural'}
${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ''}
${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Style Personality Traits: ${userProfile.communicationStyleTraits.join(', ')}` : ''}
` : 'User: Alex, a person with speech difficulties and clear cognition.';

    const expandPrompt = `You are the AAC response expansion engine for "Shadow Speak AI", empowering a person with speech difficulties to communicate with speed, depth, and full autonomy.

CONVERSATION CONTEXT (Question or incoming dialogue from listener):
"${transcript || 'General conversation'}"

TOP-LEVEL OPTION SELECTED BY USER:
"${responseText}" (Tag / Intent: ${tag || 'Selected Option'})

USER PROFILE & PREFERENCES:
${profileText}

${languageInstruction}

CRITICAL TASK:
The user selected the specific top-level response: "${responseText}" in response to the question: "${transcript}".
Generate 4 distinct, rich, detailed, human-sounding expanded response variations that ALL specifically elaborate on this EXACT chosen option ("${responseText}") in direct reply to the incoming dialogue context ("${transcript}").

STRICT INTENT & TOPIC PRESERVATION RULES:
1. SAME INTENT & SPECIFIC TOPIC: Every single variation MUST strictly preserve the exact choice, stance, subject matter, and intent of the selected option ("${responseText}").
   - If the selected option chooses a specific alternative (e.g. "I'd prefer pasta today" or "Pizza sounds great!"), ALL 4 variations must talk about that specific choice with rich context, reasons, or details.
   - If the selected option is a refusal, disagreement, or boundary (e.g. "No, I don't feel like that"), ALL 4 variations MUST express refusal or disagreement with different styles (e.g. direct refusal, polite decline, personal boundary, alternative proposal).
   - If the selected option is a question or inquiry (e.g. "What are you having?"), ALL 4 variations MUST ask relevant questions or request details on this exact topic.
   - If the selected option is about fatigue or rest, ALL 4 variations MUST express that physical need or comfort adjustment.
   - If the selected option is an agreement/affirmation, ALL 4 variations MUST elaborate on that agreement with warmth, enthusiasm, or logistical follow-up.
2. RICH DETAILS: Each variation should be 12-25 words (in the target language script), complete, highly articulate, and expressive.
3. DISTINCT LABELS: Provide a concise descriptive label (2-4 words) for each variation (e.g., "Elaborate & Warm", "Direct & Clear", "Polite & Respectful", "Collaborative Next Step").

Return strictly valid JSON format:
{
  "options": [
    { "label": "Descriptive Label 1", "text": "Detailed sentence elaborating on the exact choice...", "tone": "${isNegative ? 'negative' : isQuestion ? 'question' : 'warm'}" },
    { "label": "Descriptive Label 2", "text": "Detailed sentence elaborating on the exact choice...", "tone": "${isNegative ? 'negative' : isQuestion ? 'question' : 'warm'}" },
    { "label": "Descriptive Label 3", "text": "Detailed sentence elaborating on the exact choice...", "tone": "${isNegative ? 'negative' : isQuestion ? 'question' : 'warm'}" },
    { "label": "Descriptive Label 4", "text": "Detailed sentence elaborating on the exact choice...", "tone": "${isNegative ? 'negative' : isQuestion ? 'question' : 'warm'}" }
  ]
}`;

    const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

    const resolvedGroqExpansionModel = (modelId && modelId.startsWith('llama')) ? modelId : (provider === 'groq' ? (modelId && modelId.startsWith('gemini') ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

    // Groq Expansion
    if (provider === 'groq' || modelId.startsWith('llama') || (!hasGeminiKey && hasGroqKey)) {
      const groqKey = userGroqKey || process.env.GROQ_API_KEY;
      if (groqKey) {
        try {
          const systemMsg = `You are the AAC response expansion engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:
{
  "options": [
    { "label": "Descriptive Label", "text": "Detailed sentence elaborating on choice...", "tone": "warm" }
  ]
}`;
          const userMsg = `${expandPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "options" array containing 4 detailed choices.`;

          const parsed = await callGroqChatOnServer(
            groqKey,
            resolvedGroqExpansionModel,
            [
              { role: "system", content: systemMsg },
              { role: "user", content: userMsg }
            ],
            0.7
          );

          if (parsed && parsed.options && Array.isArray(parsed.options) && parsed.options.length > 0) {
            return res.json({ options: parsed.options });
          }
        } catch (groqExpErr) {
          console.error("Groq expansion error on server:", groqExpErr);
        }
      }
    }

    // Gemini Expansion
    const ai = getGeminiClient();
    if (ai) {
      const response = await ai.models.generateContent({
        model: modelId.startsWith('gemini') ? modelId : DEFAULT_GEMINI_MODEL,
        contents: expandPrompt,
        config: {
          responseMimeType: "application/json",
        }
      });
      if (response.text) {
        const parsed = JSON.parse(response.text);
        if (parsed.options && Array.isArray(parsed.options) && parsed.options.length > 0) {
          return res.json({ options: parsed.options });
        }
      }
    }

    // Fallback options if AI key not configured
    return res.json({
      options: generateFallbackExpandedOptions(responseText, transcript, targetLanguage, tag)
    });
  } catch (err) {
    console.error("Error generating expanded options:", err);
    return res.json({
      options: generateFallbackExpandedOptions(req.body?.responseText, req.body?.transcript, req.body?.userProfile?.language, req.body?.tag)
    });
  }
});

function generateFallbackExpandedOptions(responseText: string = '', transcript: string = '', lang: string = 'English', tag: string = '') {
  const isNegative = /\b(no|not|don't|dont|disagree|refuse|boundary|stop|unwell|frustrated|hate|never|neither|can't|cannot|won't|wont|bad|skip|pass)\b|नहीं|ना|मना|अस्वीकृति|असहमति|डिसअग्री|रिफ्यूजल/i.test(`${responseText} ${tag}`);
  const isQuestion = /\?|\b(what|how|why|when|where|who|which|could you|can you|repeat|clarify)\b|क्या|कहाँ|कब|कैसे|कौन|बताओ|पूछ|प्रश्न/i.test(`${responseText} ${tag}`);

  if (isNegative) {
    if (lang === 'Hindi') {
      return [
        { label: 'स्पष्ट अस्वीकृति (Direct Refusal)', text: `${responseText} मैं इससे बिल्कुल सहमत नहीं हूँ और ऐसा नहीं करना चाहूँगा।`, tone: 'negative' },
        { label: 'विनम्र अस्वीकृति (Polite Decline)', text: `${responseText} पूछने के लिए धन्यवाद, परंतु मैं विनम्रतापूर्वक मना करता हूँ।`, tone: 'negative' },
        { label: 'व्यक्तिगत सीमा (Personal Boundary)', text: `${responseText} मैं इसके साथ सहज महसूस नहीं कर रहा हूँ, कृपया इसे रहने दें।`, tone: 'negative' },
        { label: 'दृढ़ निर्णय (Firm Choice)', text: `${responseText} यह विकल्प मेरे लिए सही नहीं है, कृपया इसे न करें।`, tone: 'negative' }
      ];
    }
    if (lang === 'Hinglish') {
      return [
        { label: 'डायरेक्ट रिफ्यूजल (Direct Refusal)', text: `${responseText} मैं इसके साथ बिल्कुल कम्फर्टेबल नहीं हूँ और मना करता हूँ।`, tone: 'negative' },
        { label: 'पोलाइट रिफ्यूजल (Polite Decline)', text: `${responseText} थैंक यू पूछने के लिए, पर मैं पोलाइटली मना करूँगा।`, tone: 'negative' },
        { label: 'फर्म बाउंड्री (Firm Boundary)', text: `${responseText} यह मेरे लिए वर्क नहीं करेगा, सो प्लीज़ इसे यहीं ड्रॉप कर दो।`, tone: 'negative' },
        { label: 'क्लियर डिसअग्री (Clear Disagreement)', text: `${responseText} मेरा बिल्कुल मूड नहीं है और मैं डिसअग्री करता हूँ।`, tone: 'negative' }
      ];
    }
    return [
      { label: 'Direct & Firm Refusal', text: `${responseText} I disagree with this option and strongly prefer we do not proceed.`, tone: 'negative' },
      { label: 'Polite & Respectful Decline', text: `${responseText} Thank you for asking, but I respectfully decline this choice today.`, tone: 'negative' },
      { label: 'Personal Boundary & Comfort', text: `${responseText} That really does not feel right or comfortable for me right now.`, tone: 'negative' },
      { label: 'Firm Decisive Disagreement', text: `${responseText} That is not going to work for me and I am firm on my decision.`, tone: 'negative' }
    ];
  }

  if (isQuestion) {
    if (lang === 'Hindi') {
      return [
        { label: 'विस्तृत प्रश्न (Detailed Inquiry)', text: `${responseText} क्या आप इसके बारे में थोड़ा और विस्तार से समझा सकते हैं?`, tone: 'question' },
        { label: 'सहयोगात्मक राय (Collaborative Input)', text: `${responseText} आपकी व्यक्तिगत पसंद या सलाह क्या है, मुझे भी बताएं।`, tone: 'question' },
        { label: 'समय व योजना (Logistics Question)', text: `${responseText} इसमें कितना समय लगेगा और हमारी क्या योजना है?`, tone: 'question' },
        { label: 'स्पष्टीकरण निवेदन (Clarification)', text: `${responseText} कृपया थोड़ा और स्पष्ट करें ताकि हम सही फैसला लें।`, tone: 'question' }
      ];
    }
    if (lang === 'Hinglish') {
      return [
        { label: 'डिटेल्ड क्वेश्चन (Detailed Inquiry)', text: `${responseText} क्या तुम मुझे इसके बारे में थोड़ा और डिटेल्स बता सकते हो?`, tone: 'question' },
        { label: 'कोलैबोरेटिव क्वेश्चन (Collaborative Input)', text: `${responseText} तुम्हारा क्या पर्सनल ओपिनियन है, मुझे भी बताओ।`, tone: 'question' },
        { label: 'टाइम & प्लानिंग (Logistics)', text: `${responseText} इसमें कितना टाइम लगेगा और क्या प्लान है?`, tone: 'question' },
        { label: 'क्लैरिफिकेशन (Clarification)', text: `${responseText} प्लीज़ थोड़ा और डिटेल में बताओ ताकि सब क्लियर हो जाए।`, tone: 'question' }
      ];
    }
    return [
      { label: 'Detailed Inquiry', text: `${responseText} Could you share a few more details so we can discuss it thoroughly?`, tone: 'question' },
      { label: 'Collaborative Question', text: `${responseText} I would love to hear your thoughts and recommendation on this as well.`, tone: 'question' },
      { label: 'Timing & Logistics', text: `${responseText} What is the timeline and what are the exact steps we would take?`, tone: 'question' },
      { label: 'Contextual Clarification', text: `${responseText} Please give me a little more context so we make the best decision.`, tone: 'question' }
    ];
  }

  // General / Affirmative / Alternative / Preference
  if (lang === 'Hindi') {
    return [
      { label: 'विस्तृत एवं सौम्य (Detailed & Warm)', text: `${responseText} मुझे लगता है कि यह बहुत अच्छा विकल्प रहेगा और हम सब इसका आनंद ले सकते हैं।`, tone: 'warm' },
      { label: 'उत्साही सहमति (Enthusiastic)', text: `${responseText} यह विचार मुझे बहुत पसंद आया और मैं इसके लिए पूरी तरह तैयार हूँ।`, tone: 'warm' },
      { label: 'सहयोगात्मक योजना (Collaborative)', text: `${responseText} चलिए इसी योजना पर आगे बढ़ते हैं, यही सबसे उत्तम समाधान है।`, tone: 'warm' },
      { label: 'आभार व पुष्टि (Grateful Confirmation)', text: `${responseText} पूछने और मेरा ध्यान रखने के लिए आपका बहुत-बहुत धन्यवाद।`, tone: 'warm' }
    ];
  }

  if (lang === 'Hinglish') {
    return [
      { label: 'इलाबोरेट & वार्म (Detailed & Warm)', text: `${responseText} आई थिंक यह आईडिया एकदम बेस्ट रहेगा और हम सब एन्जॉय करेंगे।`, tone: 'warm' },
      { label: 'फुल अग्रीमेंट (Enthusiastic)', text: `${responseText} यह एकदम परफेक्ट प्लान है और मैं इसके लिए 100% रेडी हूँ!`, tone: 'warm' },
      { label: 'कोलैबोरेटिव अग्री (Collaborative)', text: `${responseText} चलो इसी के साथ आगे बढ़ते हैं, यह हमारे लिए सबसे बेस्ट ऑप्शन है।`, tone: 'warm' },
      { label: 'वार्म अप्रिशिएशन (Grateful Confirmation)', text: `${responseText} थैंक यू सो मच मुझसे पूछने और केयर करने के लिए।`, tone: 'warm' }
    ];
  }

  return [
    { label: 'Elaborate & Warm', text: `${responseText} I feel this is the best path forward, and I really appreciate you checking with me.`, tone: 'warm' },
    { label: 'Enthusiastic Confirmation', text: `${responseText} That sounds wonderful and I am completely on board with that choice.`, tone: 'warm' },
    { label: 'Collaborative Action', text: `${responseText} Let's go ahead with that right away—I think it will work out great.`, tone: 'warm' },
    { label: 'Thoughtful Nuance', text: `${responseText} That fits my preferences and gives me great comfort right now.`, tone: 'warm' }
  ];
}

// Fallback smart response generator if AI API isn't provided or fails
function generateFallbackResponses(transcript?: string, lang: string = 'English') {
  if (lang === 'Hindi') {
    return [
      { id: "fb-hi-1", text: "हाँ, यह मुझे बहुत पसंद है!", tag: "स्वीकृति", details: "हाँ, यह मुझे बहुत पसंद है। चलिए यही करते हैं।" },
      { id: "fb-hi-2", text: "नहीं, मुझे यह पसंद नहीं आया।", tag: "अस्वीकृति / असहमति", details: "नहीं, मैं इससे सहमत नहीं हूँ। मुझे यह विचार पसंद नहीं आया।" },
      { id: "fb-hi-3", text: "मुझे थोड़ा आराम चाहिए।", tag: "निवेदन", details: "मुझे थोड़ा आराम चाहिए, हम बाद में बात करेंगे।" },
      { id: "fb-hi-4", text: "धन्यवाद, मुझे बताने के लिए।", tag: "आभार", details: "धन्यवाद, मुझे बताने के लिए। मैं समझ गया।" },
      { id: "fb-hi-5", text: "क्या आप फिर से दोहरा सकते हैं?", tag: "प्रश्न", details: "क्या आप फिर से दोहरा सकते हैं? मुझे ठीक से सुनाई नहीं दिया।" }
    ];
  }

  if (lang === 'Hinglish') {
    return [
      { id: "fb-hg-1", text: "हाँ, यह आईडिया बिल्कुल परफेक्ट है!", tag: "अग्री", details: "हाँ, यह आईडिया बिल्कुल परफेक्ट है, चलो प्लान बनाते हैं।" },
      { id: "fb-hg-2", text: "नो, मुझे यह आईडिया पसंद नहीं है।", tag: "रिफ्यूजल / डिसअग्री", details: "नो, मैं इसके साथ कम्फर्टेबल नहीं हूँ। चलो कुछ और ट्राय करते हैं।" },
      { id: "fb-hg-3", text: "मैं थोड़ा बिज़ी हूँ, थोड़ी देर में बात करते हैं।", tag: "पॉज़", details: "मैं थोड़ा बिज़ी हूँ, थोड़ी देर में आराम से बात करते हैं।" },
      { id: "fb-hg-4", text: "थैंक यू सो मच बताने के लिए!", tag: "थैंक्स", details: "थैंक यू सो मच बताने के लिए, आई रियली अप्रिशिएट इट।" },
      { id: "fb-hg-5", text: "क्या आप प्लीज़ रिपीट कर सकते हैं?", tag: "क्वेश्चन", details: "क्या आप प्लीज़ रिपीट कर सकते हैं? लास्ट पार्ट समझ नहीं आया।" }
    ];
  }

  const lower = (transcript || "").toLowerCase();

  if (lower.includes("pizza") || lower.includes("pasta") || lower.includes("dinner") || lower.includes("food") || lower.includes("eat")) {
    return [
      { id: "fb-1", text: "Pizza sounds great!", tag: "Direct Answer", details: "Pizza sounds great! I'd love a slice of pepperoni or cheese." },
      { id: "fb-2", text: "No, I don't feel like eating pizza or pasta.", tag: "Negative / Refusal", details: "No, I don't feel like eating pizza or pasta tonight. Let's get something lighter like soup." },
      { id: "fb-3", text: "I'd prefer pasta today.", tag: "Alternative", details: "I'd prefer pasta today with a fresh salad on the side." },
      { id: "fb-4", text: "I'm not very hungry right now.", tag: "Statement", details: "I'm not very hungry right now, maybe just a warm soup or drink later." },
      { id: "fb-5", text: "What are you having?", tag: "Follow-up", details: "What are you having? Surprise me with your favorite choice!" }
    ];
  }

  if (lower.includes("how are you") || lower.includes("feeling") || lower.includes("today")) {
    return [
      { id: "fb-1", text: "I'm feeling good today, thank you!", tag: "Positive", details: "I'm feeling good today, thank you for checking in on me." },
      { id: "fb-2", text: "I'm actually feeling quite frustrated and unwell today.", tag: "Negative Thought", details: "I'm actually feeling quite frustrated and unwell today. I need some quiet time." },
      { id: "fb-3", text: "A bit tired, but hanging in there.", tag: "Honest", details: "A bit tired, but hanging in there and happy to chat." },
      { id: "fb-4", text: "Ready for a peaceful day.", tag: "Calm", details: "Ready for a peaceful day with family and friends." },
      { id: "fb-5", text: "How are you doing today?", tag: "Question", details: "How are you doing today? Tell me how your day is going." }
    ];
  }

  return [
    { id: "fb-1", text: "Yes, that sounds good to me.", tag: "Affirmation", details: "Yes, that sounds good to me. Let's go ahead with that plan." },
    { id: "fb-2", text: "No, I disagree and don't want to do that.", tag: "Negative / Boundary", details: "No, I disagree and I'm not comfortable doing that right now." },
    { id: "fb-3", text: "Could we talk about that in a moment?", tag: "Pause", details: "Could we talk about that in a moment? I just need a quick rest." },
    { id: "fb-4", text: "Thank you for letting me know.", tag: "Gratitude", details: "Thank you for letting me know. I really appreciate it!" },
    { id: "fb-5", text: "Can you repeat that for me?", tag: "Clarification", details: "Can you repeat that for me? I didn't quite catch the last part." }
  ];
}

// 3. ElevenLabs Voices proxy
app.post("/api/elevenlabs/voices", async (req, res) => {
  try {
    const apiKey = req.headers['x-elevenlabs-key'] as string || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      return res.status(400).json({ error: "ElevenLabs API Key required" });
    }

    const response = await fetch("https://api.elevenlabs.io/v1/voices", {
      headers: {
        "xi-api-key": apiKey,
        "Accept": "application/json"
      }
    });

    if (!response.ok) {
      const errText = await response.text();
      return res.status(response.status).json({ error: errText || "Failed to fetch ElevenLabs voices" });
    }

    const data = await response.json();
    return res.json(data);
  } catch (err: any) {
    console.error("ElevenLabs voices fetch error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// 4. ElevenLabs TTS Proxy
app.post("/api/elevenlabs/tts", async (req, res) => {
  try {
    const { text, voiceId } = req.body;
    const apiKey = req.headers['x-elevenlabs-key'] as string || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;

    if (!apiKey) {
      return res.status(400).json({ error: "ElevenLabs API key is required" });
    }

    if (!text) {
      return res.status(400).json({ error: "Text parameter is required" });
    }

    const targetVoiceId = voiceId || "21m00Tcm4TlvDq8ikWAM"; // Default Rachel or custom cloned voice

    const elevenRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${targetVoiceId}`, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg"
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_turbo_v2_5", // Fast low-latency model ideal for AAC
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.8,
          style: 0.1,
          use_speaker_boost: true
        }
      })
    });

    if (!elevenRes.ok) {
      const errorText = await elevenRes.text();
      console.error("ElevenLabs TTS error response:", errorText);
      return res.status(elevenRes.status).json({ error: errorText || "ElevenLabs TTS request failed" });
    }

    const audioBuffer = await elevenRes.arrayBuffer();
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Length", audioBuffer.byteLength.toString());
    return res.send(Buffer.from(audioBuffer));
  } catch (err: any) {
    console.error("ElevenLabs TTS handler error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(currentDirName, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Shadow Speak AI Server listening on http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;
