import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import passport from 'passport';
import GoogleStrategy from 'passport-google-oauth20';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "NO_GOOGLE_CLIENT_ID_SET";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "NO_GOOGLE_CLIENT_SECRET_SET";
const CALLBACK_PATH = "/auth/google/callback";

dotenv.config();

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const DEFAULT_GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const DEFAULT_OLLAMA_BASE_URL = process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL || "http://localhost:11434";

const currentFileName = typeof __filename === "string"
  ? __filename
  : typeof import.meta !== "undefined" && import.meta.url
    ? fileURLToPath(import.meta.url)
    : path.join(process.cwd(), "server.ts");
const currentDirName = path.dirname(currentFileName);

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

app.use(express.json());

// 5. Google SSO Authentication Handler
// Passport configuration
passport.use(new GoogleStrategy({
  clientID: GOOGLE_CLIENT_ID,
  clientSecret: GOOGLE_CLIENT_SECRET,
  callbackURL: CALLBACK_PATH,
  scope: ["email", "profile"]
},
async (accessToken, refreshToken, profile, done) => {
  // In a real app: find user by provider, or create_user
  console.log("[SSO] Google profile received:", profile.id);
  return done(null, profile); 
}));

// Serialization (required for stateless sessions)
passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => {
  // In a real app: fetch user from DB using ID
  done(null, { id: id, name: "Mocked User" });
});

// Middleware to require login
const isAuthenticated = (req, res, next) => {
  if (req.isAuthenticated && req.isAuthenticated()) {
    return next();
  }
  res.redirect("/login"); // Assume a login page exists
};

// Auth routes setup
app.get("/auth/google", passport.authenticate("google", { scope: ["email", "profile"] }));

app.get(CALLBACK_PATH, 
  passport.authenticate("google", { failureRedirect: "/login" }),
  (req, res) => {
    res.redirect("/success?auth=google"); // Assume a success page exists
  }
);
app.use(isAuthenticated);
console.log("[SSO] Google Strategy and Routes added to express app.");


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
function extractJsonFromText(rawText) {
  if (!rawText || !rawText.trim()) throw new Error('Empty response from AI');

  // Strip reasoning blocks like <think>...</think> (e.g. DeepSeek R1 / Qwen models on Groq)
  let text = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Extract from markdown code fences if present
  if (text.includes('```')) {
    const match = text.match(/```(?:json)?[\s]*([\s\S]*?)\s*```/i);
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
          .replace(/,\s*([}\\]])/g, '$1')
          .replace(/[\\u0000-\\u001F\\u007F-\\u009F]/g, ' ');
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
        const fixed = candidate.replace(/,\s*([}\\]])/g, '$1');
        return JSON.parse(fixed);
      }
    }

    throw new Error(`Failed to parse valid JSON: ${initialErr instanceof Error ? initialErr.message : String(initialErr)}`);
  }
}

async function callGroqChatOnServer(groqKey, modelId, messages, temperature = 0.6) {
  const model = modelId || DEFAULT_GROQ_MODEL;
  const isReasoning = model.toLowerCase().includes('deepseek') || model.toLowerCase().includes('r1') || model.toLowerCase().includes('qwen') || model.toLowerCase().includes('gpt-oss');

  const requestPayload = {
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

// Helper to call a locally-running Ollama server (OpenAI-agnostic native chat endpoint)
async function callOllamaChat(baseUrl, model, messages, temperature = 0.6, numPredict = 1536) {
  const base = (baseUrl || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');

  const run = async (withFormat) =>
    fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        ...(withFormat ? { format: 'json' } : {}),
        options: { temperature, num_predict: numPredict },
      }),
    });

  // Some Ollama versions/models don't implement structured "format:json" output and
  // answer 501 "structured output is unavailable". In that case fall back to plain
  // text and let extractJsonFromText salvage the JSON from the model's natural output.
  let res = await run(true);
  if (!res.ok) {
    const firstErr = await res.text().catch(() => '');
    if (res.status === 501 || /structured output|format/i.test(firstErr)) {
      console.warn(`[Ollama] ${model}: format:json unsupported (status ${res.status}); retrying as plain text`);
      res = await run(false);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => firstErr);
      console.error(`[Ollama chat error] ${res.status} for ${base} / ${model}:`, errText);
      throw new Error(`Ollama API Error (${res.status}): ${errText}`);
    }
  }
  
  const data = await res.json();
  const content = (data && (data.message?.content ?? data.response)) || '';
  if (!content || !content.trim()) {
    throw new Error('Ollama returned empty response content.');
  }

  return content;
}

// 1. Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    hasElevenLabsKey: !!process.env.ELEVENLABS_API_KEY,
    hasGroqKey: !!process.env.GROQ_API_KEY,
    hasOllama: true,
    ollamaBaseUrl: DEFAULT_OLLAMA_BASE_URL,
    generateTopicPhrases: true,
  });
});

// 1b. List locally-available Ollama models. Proxy for GET /api/tags so the browser
// can populate a model dropdown without hitting Ollama's port (which has no CORS).
app.get("/api/ollama/models", async (req, res) => {
  try {
    const rawUrl = ((req.query.url || DEFAULT_OLLAMA_BASE_URL).trim());
    const base = rawUrl.replace(/\/+$/, "");
    const tagsRes = await fetch(`${base}/api/tags`);
    if (!tagsRes.ok) {
      const errText = await tagsRes.text();
      console.error(`[Ollama /api/tags] error ${tagsRes.status} from ${base}:`, errText);
      return res.status(502).json({ ok: false, error: `Ollama /api/tags failed (${tagsRes.status}): ${errText}`, models: [], url: base });
    }

    const data = await tagsRes.json();
    const rawList = Array.isArray(data?.models) ? data.models : [];
    const models = rawList
      .map((m) => (typeof m?.name === "string" ? m.name : ""))
      .filter((name) => Boolean(name));

    return res.json({
      ok: true,
      url: base,
      count: models.length,
      models,
      details: rawList.map((m) => ({
        name: m?.name || "",
        family: m?.details?.family || "",
        size: m?.size || 0,
        modified_at: m?.modified_at || null,
      })),
    });
  } catch (err) {
    console.error("[Ollama /api/tags] unreachable:", err?.message || err);
    return res.status(500).json({
      ok: false,
      error: err?.message || "Failed to reach Ollama server (is it running?)",
      models: [],
      url: (req.query.url || DEFAULT_OLLAMA_BASE_URL),
    });
  }
});


// 2. Predict Responses endpoint using Gemini or Groq AI models
app.post("/api/predict-responses", async (req, res) => {
  try {
    const { transcript, userProfile, currentSpeakers, count = 4, aiModelConfig, conversationHistory } = req.body;

    const provider = aiModelConfig?.provider || 'gemini';
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers['x-groq-key'] || 
      ((req as any).headers['x-groq-key'] as string)
    );

    const targetLanguage = userProfile?.language || 'English';

    const profileText = userProfile ? `
  You are and an assistant for User Name: ${userProfile.name || 'Alex'}
  Target Language: ${targetLanguage}
  Communication Context: Person with speech difficulties and has mobility issues; communicates using supportive conversation tools.
  Caregiver / Listener Context: ${userProfile.caregiverContext || 'Family member or friend'}
  Preferred Tone: ${userProfile.tone || 'Warm & Natural'}
  Key Relationships: ${userProfile.relationships || 'Family, healthcare providers, friends'}
  ${userProfile.conditionNotes ? `communication Notes: ${userProfile.conditionNotes}` : ''}
` : `
  User Name: Alex
  Target Language: English
  Communication Context: Person with speech difficulties; communicates using supportive conversation tools.
  Caregiver / Listener Context: Family member or friend
  Preferred Tone: Warm & Natural
  Key Relationships: Family, healthcare providers, friends`;

    const historyText = Array.isArray(conversationHistory) && conversationHistory.length > 0
      ? conversationHistory.slice(-4).map((entry) => {
          return `- [${entry.timestamp || 'Recent'}] "${entry.text}";
        }).join('\n')
      : '';

    const prompt = `Context:
User Profile & Preferences:
${profileText}

Memory:
${historyText || '- None'}

Latest input: "${transcript || 'Do you want some water?'}";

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
3. Each text must be 1-14 words; respect Preferred tone and communication Notes. each tag must be under 3 words.
4. Do not generate details in this call. Details are fetched separately when the user opens a response.

Return only valid JSON: {"responses":[{"id":"p1","text":"...","tag":"..."}]}`;

  const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

  const resolvedGroqModel = (modelId && modelId.startsWith('llama')) ? modelId : (provider === 'groq' ? (modelId && modelId.startsWith('gemini') ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

  // 2A-OLLAMA. Ollama (local) handler — honored when the user explicitly chose the local Ollama provider.
if (provider === 'ollama') {
    try {
      const ollamaBase = aiModelConfig?.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL;
      const ollamaModel = modelId || 'llama3.1';
      const systemMsg = `You are the AAC prediction engine for "Shadow Speak AI". You will be generating responses on behalf of user which user will choose from to speak. Output strictly valid JSON object matching this schema:\n{
  "responses": [
    { "id": "p1", "text": "Exact short sentence to speak", "tag": "Short Label" }
  ]\n}`;
      const userMsg = `${prompt}\n\nIMPORTANT: Output ONLY a valid JSON object with the "responses" key containing an array of response options.`;

      console.log(`[Ollama predict] base=${ollamaBase} model=${ollamaModel}`);
      const raw = await callOllamaChat(
        ollamaBase,
        ollamaModel,
        [
          { role: 'system', content: systemMsg },
          { role: 'user', content: userMsg },
        ],
        0.6,
        1152
      );

      try {
        const parsed = extractJsonFromText(raw);
        if (parsed && parsed.responses && Array.isArray(parsed.responses) && parsed.responses.length > 0) {
          const responsesWithIds = parsed.responses.map((item, idx) => ({
            id: item.id || `ollama-${Date.now()}-${idx}`,
            text: item.text,
            tag: item.tag || 'Suggested',
          }));
          console.log(`[Ollama predict] ${responsesWithIds.length} responses from ${ollamaModel}`);
          return res.json({ responses: responsesWithIds, providerUsed: 'ollama', modelUsed: ollamaModel });
        }
        console.warn('[Ollama predict] no "responses" array parsed, falling back');
      } catch (jsonErr) {
        console.warn('[Ollama predict] JSON parse failed, falling back:', jsonErr?.message || jsonErr);
      }
    } catch (ollamaErr) {
      console.error('[Ollama predict] error:', ollamaErr?.message || ollamaErr);
    }

    // Graceful fallback so the AAC workflow never blocks when Ollama is unavailable
    return res.json({
      responses: generateFallbackResponses(transcript, targetLanguage),
      providerUsed: 'local-fallback',
      modelUsed: (aiModelConfig && aiModelConfig.modelId) || 'ollama',
      ollamaError: true,
    });
}

// 2A. Groq AI Handler
if (provider === 'groq' || modelId.startsWith('llama') || (!hasGeminiKey && hasGroqKey)) {
  const groqKey = userGroqKey || process.env.GROQ_API_KEY;

  if (groqKey) {
    try {
      const systemMsg = `You are the AAC prediction engine for "Shadow Speak AI". You will be generating responses on behalf of user which user will choose from to speak. Output strictly valid JSON object matching this schema:\n{
  "responses": [
    { "id": "p1", "text": "Exact short sentence to speak", "tag": "Short Label" }
  ]\n}`;
      const userMsg = `${prompt}\n\nIMPORTANT: Output valid JSON object with the "responses" key containing an array of response options.`;

      const parsed = await callGroqChatOnServer(
        groqKey,
        resolvedGroqModel,
        [
          { role: "system", content: systemMsg },
          { role: "user", content: userMsg }
        ],
        0.6);

      if (parsed && parsed.responses && Array.isArray(parsed.responses) && parsed.responses.length > 0) {
        const responsesWithIds = parsed.responses.map((item, idx) => ({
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

if (ai) {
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
    const responsesWithIds = (parsed.responses || []).map((item, idx) => ({
      id: item.id || `opt-${Date.now()}-${idx}`,
      text: item.text,
      tag: item.tag || "Suggested",
    }));
    return res.json({ responses: responsesWithIds, providerUsed: 'gemini', modelUsed: geminiModel });
  }
}

// 2C. Expand Response / Detailed Options endpoint
app.post("/api/expand-response", async (req, res) => {
  try {
    const { responseText, tag, transcript, userProfile, aiModelConfig } = req.body;
    const targetLanguage = userProfile?.language || 'English';
    const provider = aiModelConfig?.provider || 'gemini';
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers['x-groq-key'] || ((req as any).headers['x-groq-key'] as string));

    let languageInstruction = '';
    if (targetLanguage === 'Hindi') {
      languageInstruction = 'Generate ALL expanded option texts and labels strictly in HINDI using DEVANAGARI SCRIPT (देवनागरी लिपि).';
    } else if (targetLanguage === 'Hinglish') {
      languageInstruction = 'Generate ALL expanded option texts and labels strictly in HINGLISH using DEVANAGARI SCRIPT (देवनागरी लिपि).';
    } else {
      languageInstruction = 'Generate expanded option texts in natural English.';
    }

    const isNegative = /\\b(no|not|don't|dont|disagree|refuse|boundary|stop|unwell|frustrated|hate|never|neither|can't|cannot|won't|wont|bad|skip|pass)\\b|नहीं|ना|मना|अस्वीकृति|असहमति|डिसअग्री|रिफ्यूजल/i.test(`${responseText} ${tag}`);
    const isQuestion = /\\?|\\b(what|how|why|when|where|who|which|could you|can you|repeat|clarify)\\b|क्या|कहाँ|कब|कैसे|कौन|बताओ|पूछ|प्रश्न/i.test(`${responseText} ${tag}`);
    const isEnergy = /\\b(tired|rest|energy|sleep|exhausted|quiet|break|nap|pain|lie down|relax|hungry)\\b|आराम|थक|नींद|एनर्जी|रेस्ट|विश्राम|शांति/i.test(`${responseText} ${tag}`);

    const profileText = userProfile ? `
User Name: ${userProfile.name || 'Alex'}
Target Language: ${targetLanguage}
Tone: ${userProfile.tone || 'Warm, natural'}
${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ''}
${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Style Personality Traits: ${userProfile.communicationStyleTraits.join(', ')}` : ''}
` : `User: Alex, a person with speech difficulties and clear cognition.`;

    const expandPrompt = `You are the AAC response expansion engine for "Shadow Speak AI", empowering a person with speech difficulties to communicate with speed, depth, and full autonomy.

CONVERSATION CONTEXT (Question or incoming dialogue from listener):
"${transcript || 'General conversation'}";

TOP-LEVEL OPTION SELECTED BY USER:
"${responseText}" (Tag / Intent: ${tag || 'Selected Option'})

USER PROFILE & PREFERENCES:
${profileText}

${languageInstruction}

CRITICAL TASK:
The user selected the specific top-level response: "${responseText}" in response to the incoming dialogue context.
Generate 4 distinct, rich, detailed, human-sounding expanded response variations that ALL specifically elaborate on this EXACT chosen option ("${responseText}") in direct reply to the incoming dialogue context.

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
{"options":[
    {"id":"p1", "text":"Exact short sentence to speak", "tag":"Short Label"}
]}";

  const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

  const resolvedGroqExpansionModel = (modelId && modelId.startsWith('llama')) ? modelId : (provider === 'groq' ? (modelId && modelId.startsWith('gemini') ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

  // Ollama Expansion Handler
  if (provider === 'ollama') {
    try {
      const ollamaBase = aiModelConfig?.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL;
      const ollamaModel = modelId || 'llama3.1';
      const systemMsg = `You are the AAC response expansion engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "options": [
    { "label": "Descriptive Label", "text": "Detailed sentence elaborating on choice...", "tone": "warm" }
  ]\n}`;
      const userMsg = `${expandPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "options" array containing 4 detailed choices.`;

      console.log(`[Ollama expand] base=${ollamaBase} model=${ollamaModel}`);
      const raw = await callOllamaChat(
        ollamaBase,
        ollamaModel,
        [
          { role: 'system', content: systemMsg },
          { role: 'user', content: userMsg }
        ],
        0.7,
        1400
      );

      try {
        const parsed = extractJsonFromText(raw);
        if (parsed && parsed.options && Array.isArray(parsed.options) && parsed.options.length > 0) {
          return res.json({ options: parsed.options, providerUsed: 'ollama', modelUsed: ollamaModel });
        }
        console.warn('[Ollama expand] no "options" array parsed, falling back');
      } catch (jsonErr) {
        console.warn('[Ollama expand] JSON parse failed, falling back:', jsonErr?.message || jsonErr);
      }
    } catch (ollamaErr) {
      console.error('[Ollama expand] error:', ollamaErr?.message || ollamaErr);
    }

    // Graceful fallback
    return res.json({
      options: generateFallbackExpandedOptions(responseText, transcript, targetLanguage, tag),
      providerUsed: 'local-fallback',
      modelUsed: (aiModelConfig && aiModelConfig.modelId) || 'ollama',
      ollamaError: true,
    });
  }
// Groq Expansion
if (provider === 'groq' || modelId.startsWith('llama') || (!hasGeminiKey && hasGroqKey)) {
  const groqKey = userGroqKey || process.env.GROQ_API_KEY;

  if (groqKey) {
    try {
      const systemMsg = `You are the AAC response expansion engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "options": [
    { "label": "Descriptive Label", "text": "Detailed sentence elaborating on choice...", "tone": "warm" }
  ]\n}`;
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

  // Gemini Expansion
  const ai = getGeminiClient();
  if (ai) {
    try {
      const response = await ai.models.generateContent({
        model: modelId.startsWith('gemini') ? modelId : DEFAULT_GEMINI_MODEL,
        contents: expandPrompt,
        config: {
          responseMimeType: "application/json",
        }
      });

      const jsonText = response.text;
      if (jsonText) {
        const parsed = JSON.parse(jsonText);
        if (parsed.options && Array.isArray(parsed.options) && parsed.options.length > 0) {
          return res.json({ options: parsed.options });
        }
      }
    } catch (geminiErr) {
      console.error("Gemini expansion error on server:", geminiErr);
    }
  }

  // Fallback options
  return res.json({
    options: generateFallbackExpandedOptions(responseText, transcript, targetLanguage, tag)
  });
});


// 2D. Family View "Things I might want to say" — topic phrase engine.
app.post("/api/generate-topic-phrases", async (req, res) => {
  try {
    const { topic, userProfile, count = 5, aiModelConfig } = req.body;

    // Validate topic is a non-empty string
    if (typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ ok: false, error: "topic is required and must be a non-empty string" });
    }
    const cleanTopic = topic.trim();

    // Normalize the requested count but keep at least 5 phrases so the feature always works.
    const requestCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

    const targetLanguage = userProfile?.language || "English";
    const provider = aiModelConfig?.provider || "gemini";
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers["x-groq-key"] || ((req as any).headers['x-groq-key'] as string));

    let languageInstruction = "";
    if (targetLanguage === "Hindi") {
      languageInstruction = "Generate ALL phrases strictly in HINDI using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else if (targetLanguage === "Hinglish") {
      languageInstruction = "Generate ALL phrases strictly in HINGLISH using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else {
      languageInstruction = "Generate all phrases in clear, natural English.";
    }

    const profileText = userProfile
      ? `
User Name: ${userProfile.name || "Alex"}
Target Language: ${targetLanguage}
Tone: ${userProfile.tone || "Warm & Natural"}
${userProfile.caregiverContext ? `Caregiver / Listener Context: ${userProfile.caregiverContext}` : ""}
${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ""}
${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Style Personality Traits: ${userProfile.communicationStyleTraits.join(", ")}` : ""}
`
      : `
User Name: Alex
Target Language: English
Tone: Warm & Natural`;

    const phrasesPrompt = `You are the Family-Topic phrase engine for "Shadow Speak AI". The user (who has speech difficulties) wants ${requestCount} natural, varied, ready-to-speak sentences the person "might want to SAY" about a given topic, spoken in the first person.

TOPIC FOR THIS REQUEST: "${cleanTopic}"

USER PROFILE & PREFERENCES:
${profileText}

${languageInstruction}

CRITICAL TASK:
Generate ${requestCount} distinct, natural, varied first-person phrases the user might want to say about the topic "${cleanTopic}".
1. Each phrase must be a complete, speakable sentence (1-14 words) in the target language script and respect the preferred tone.
2. Mix different intents across the ${requestCount} phrases: a question, an opinion/statement, a request or need, an emotion, and a suggestion.
3. Each phrase must have a short "tag" label (under 3 words) describing its intent.

Return ONLY valid JSON matching this schema:
{"phrases":[
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label"}
]}
`;

    const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

    const resolvedGroqModel = (modelId && modelId.startsWith("llama")) ? modelId : (provider === "groq" ? (modelId && modelId.startsWith("gemini") ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

    // Ollama (local) handler
    if (provider === "ollama") {
      try {
        const ollamaBase = aiModelConfig?.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL;
        const ollamaModel = modelId || "llama3.1";
        const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]
}`;
        const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

        console.log(`[Ollama topic] base=${ollamaBase} model=${ollamaModel} topic="${cleanTopic}"`);

        const raw = await callOllamaChat(
          ollamaBase,
          ollamaModel,
          [
            { role: "system", content: systemMsg },
            { role: "user", content: userMsg }
          ],
          0.7,
          992
        );

        try {
          const parsed = extractJsonFromText(raw);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "ollama", modelUsed: ollamaModel });
          }
          console.warn("[Ollama topic] too few 'phrases' parsed, falling back");
        } catch (jsonErr) {
          console.warn("[Ollama topic] JSON parse failed, falling back:", jsonErr?.message || jsonErr);
        }
      } catch (ollamaErr) {
        console.error("[Ollama topic] error:", ollamaErr?.message || ollamaErr);
      }

      return res.json({
        topic: cleanTopic,
        phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
        providerUsed: "local-fallback",
        modelUsed: (aiModelConfig && aiModelConfig.modelId) || "ollama",
        ollamaError: true,
      });
    }

    // Groq handler
    if (provider === "groq" || modelId.startsWith("llama") || (!hasGeminiKey && hasGroqKey)) {
      const groqKey = userGroqKey || process.env.GROQ_API_KEY;
      if (groqKey) {
        try {
          const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]\n}`;
          const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

          const parsed = await callGroqChatOnServer(
            groqKey,
            resolvedGroqModel,
            [
              { role: "system", content: systemMsg },
              { role: "user", content: userMsg }
            ],
            0.7
          );

          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "groq", modelUsed: modelId });
          }
        } catch (groqErr) {
          console.error("Groq topic-phrase error on server:", groqErr);
        }
      }
    }

    // Gemini handler (Default / Fallback)
    const ai = getGeminiClient();
    if (ai) {
      try {
        const geminiModel = modelId && modelId.startsWith("gemini") ? modelId : DEFAULT_GEMINI_MODEL;
        const response = await ai.models.generateContent({
          model: geminiModel,
          contents: phrasesPrompt,
          config: {
            responseMimeType: "application/json",
          }
        });

        const jsonText = response.text;
        if (jsonText) {
          const parsed = JSON.parse(jsonText);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "gemini", modelUsed: geminiModel });
          }
        }
      } catch (geminiErr) {
        console.error("Gemini topic-phrase error on server:", geminiErr);
      }
    }

    // Fallback options
    return res.json({
      topic: cleanTopic,
      phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
      providerUsed: "local-fallback",
      modelUsed: modelId,
    });
  } catch (err) {
    console.error("Error generating topic phrases:", err);
    return res.json({
      topic: (typeof req.body?.topic === "string" ? req.body.topic : "topic"),
      phrases: generateFallbackTopicPhrases(req.body?.topic, req.body?.userProfile?.language, req.body?.count || 5),
      providerUsed: "local-fallback",
      modelUsed: (req.body?.aiModelConfig && req.body?.aiModelConfig.modelId) || "ollama",
    });
  }
});


// Normalize & validate a parsed "phrases" array into { id, text, tag } items.
function normalizeTopicPhrases(rawPhrases) {
  if (!Array.isArray(rawPhrases) || rawPhrases.length === 0) return null;

  const cleaned = rawPhrases
    .filter((p) => p && typeof p.text === "string" && p.text.trim());

  if (cleaned.length === 0) return null;

  return cleaned.map((p, idx) => ({
    id: typeof p.id === "string" && p.id.trim() ? p.id : `tp-${Date.now()}-${idx}`,
    text: p.text.trim(),
    tag: typeof p.tag === "string" && p.tag.trim() ? p.tag.trim() : "Suggested",
  }));
}


// Local rule-based fallback topic phrases
function generateFallbackTopicPhrases(topic = "this topic", lang = "English", count = 5) {
  const t = (topic || "this topic").trim();
  const target = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

  let base;
  if (lang === "Hindi") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में बात करना है।`, tag: "प्रस्तावना" },
      { id: "tp-fb-2", text: `${t} में आपकी मेरी मदद कर सकते हैं?`, tag: "निवेदन" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा कठिन लगा।`, tag: "चिंता" },
      { id: "tp-fb-4", text: `${t} के बारे में हम बाद में बात करेंगे।`, tag: "योजना" },
      { id: "tp-fb-5", text: `${t} को सरल भाषा में समझा सकते हैं?`, tag: "स्पष्टीकरण" },
    ];
  } else if (lang === "Hinglish") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में थोड़ा बोलना है।`, tag: "ओपनिंग" },
      { id: "tp-fb-2", text: `${t} में थोड़ी हेल्प करोगे?`, tag: "रिक्वेस्ट" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा हार्ड लगा।`, tag: "कंसर्न" },
      { id: "tp-fb-4", text: `${t} के बारे में बाद में बात करते हैं।`, tag: "प्लान" },
      { id: "tp-fb-5", text: `${t} को सरल तरीके से समझाओगे?`, tag: "क्लैरिफाई" },
    ];
  } else {
    base = [
      { id: "tp-fb-1", text: `I'd like to talk about ${t}.`, tag: "Opening" },
      { id: "tp-fb-2", text: `Can you help me with ${t}?`, tag: "Request" },
      { id: "tp-fb-3", text: `I found ${t} difficult.`, tag: "Concern" },
      { id: "tp-fb-4", text: `Let's discuss ${t} later.`, tag: "Schedule" },
      { id: "tp-fb-5", text: `Can you explain ${t} simply?`, tag: "Clarify" },
    ];
  }

  const result = base.slice(0, target);
  let i = 0;
  while (result.length < target && base.length > 0) {
    const src = base[i % base.length];
    result.push({ ...src, id: `${src.id}-r${i}` });
    i++;
  }
  return result;
}

// 3. ElevenLabs Voices proxy
app.post("/api/elevenlabs/voices", async (req, res) => {
  try {
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;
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
  } catch (err) {
    console.error("ElevenLabs voices fetch error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// 4. ElevenLabs TTS Proxy
app.post("/api/elevenlabs/tts", async (req, res) => {
  try {
    const { text, voiceId } = req.body;
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;

    if (!apiKey) {
      return res.status(400).json({ error: "ElevenLabs API key is required" });
    }

    if (!text) {
      return res.status(400).json({ error: "Text parameter is required" });
    }

    const targetVoiceId = voiceId || "21m00Tcm4TlvDq8ikWAM"; 

    const elevenRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${targetVoiceId}`, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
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
  } catch (err) {
    console.error("ElevenLabs TTS handler error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});


// 4. Family View "Things I might want to say" — topic phrase engine.
app.post("/api/generate-topic-phrases", async (req, res) => {
  try {
    const { topic, userProfile, count = 5, aiModelConfig } = req.body;

    // Validate topic is a non-empty string
    if (typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ ok: false, error: "topic is required and must be a non-empty string" });
    }
    const cleanTopic = topic.trim();

    // Normalize the requested count but keep at least 5 phrases so the feature always works.
    const requestCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

    const targetLanguage = userProfile?.language || "English";
    const provider = aiModelConfig?.provider || "gemini";
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers["x-groq-key"] || ((req as any).headers['x-groq-key'] as string));

    let languageInstruction = "";
    if (targetLanguage === "Hindi") {
      languageInstruction = "Generate ALL phrases strictly in HINDI using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else if (targetLanguage === "Hinglish") {
      languageInstruction = "Generate ALL phrases strictly in HINGLISH using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else {
      languageInstruction = "Generate all phrases in clear, natural English.";
    }

    const profileText = userProfile
      ? `
User Name: ${userProfile.name || "Alex"}
Target Language: ${targetLanguage}
Tone: ${userProfile.tone || "Warm & Natural"}
${userProfile.caregiverContext ? `Caregiver / Listener Context: ${userProfile.caregiverContext}` : ""}
${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ""}
${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Style Personality Traits: ${userProfile.communicationStyleTraits.join(", ")}` : ""}
`
      : `
User Name: Alex
Target Language: English
Tone: Warm & Natural`;

    const phrasesPrompt = `You are the Family-Topic phrase engine for "Shadow Speak AI". The user (who has speech difficulties) wants ${requestCount} natural, varied, ready-to-speak sentences the person "might want to SAY" about a given topic, spoken in the first person.

TOPIC FOR THIS REQUEST: "${cleanTopic}"

USER PROFILE & PREFERENCES:
${profileText}

${languageInstruction}

CRITICAL TASK:
Generate ${requestCount} distinct, natural, varied first-person phrases the user might want to say about the topic "${cleanTopic}".
1. Each phrase must be a complete, speakable sentence (1-14 words) in the target language script and respect the preferred tone.
2. Mix different intents across the ${requestCount} phrases: a question, an opinion/statement, a request or need, an emotion, and a suggestion.
3. Each phrase must have a short "tag" label (under 3 words) describing its intent.

Return ONLY valid JSON matching this schema:
{"phrases":[
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label"}
]}
`;

    const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

    const resolvedGroqModel = (modelId && modelId.startsWith("llama")) ? modelId : (provider === "groq" ? (modelId && modelId.startsWith("gemini") ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

    // Ollama (local) handler
    if (provider === "ollama") {
      try {
        const ollamaBase = aiModelConfig?.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL;
        const ollamaModel = modelId || "llama3.1";
        const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]
}`;
        const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

        console.log(`[Ollama topic] base=${ollamaBase} model=${ollamaModel} topic="${cleanTopic}"`);

        const raw = await callOllamaChat(
          ollamaBase,
          ollamaModel,
          [
            { role: "system", content: systemMsg },
            { role: "user", content: userMsg }
          ],
          0.7,
          992
        );

        try {
          const parsed = extractJsonFromText(raw);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "ollama", modelUsed: ollamaModel });
          }
          console.warn("[Ollama topic] too few 'phrases' parsed, falling back");
        } catch (jsonErr) {
          console.warn("[Ollama topic] JSON parse failed, falling back:", jsonErr?.message || jsonErr);
        }
      } catch (ollamaErr) {
        console.error("[Ollama topic] error:", ollamaErr?.message || ollamaErr);
      }

      return res.json({
        topic: cleanTopic,
        phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
        providerUsed: "local-fallback",
        modelUsed: (aiModelConfig && aiModelConfig.modelId) || "ollama",
        ollamaError: true,
      });
    }

    // Groq handler
    if (provider === "groq" || modelId.startsWith("llama") || (!hasGeminiKey && hasGroqKey)) {
      const groqKey = userGroqKey || process.env.GROQ_API_KEY;
      if (groqKey) {
        try {
          const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]
}`;
          const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

          const parsed = await callGroqChatOnServer(
            groqKey,
            resolvedGroqModel,
            [
              { role: "system", content: systemMsg },
              { role: "user", content: userMsg }
            ],
            0.7
          );

          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "groq", modelUsed: modelId });
          }
        } catch (groqErr) {
          console.error("Groq topic-phrase error on server:", groqErr);
        }
      }
    }

    // Gemini handler (Default / Fallback)
    const ai = getGeminiClient();
    if (ai) {
      try {
        const geminiModel = modelId && modelId.startsWith("gemini") ? modelId : DEFAULT_GEMINI_MODEL;
        const response = await ai.models.generateContent({
          model: geminiModel,
          contents: phrasesPrompt,
          config: {
            responseMimeType: "application/json",
          }
        });

        const jsonText = response.text;
        if (jsonText) {
          const parsed = JSON.parse(jsonText);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "gemini", modelUsed: geminiModel });
          }
        }
      } catch (geminiErr) {
        console.error("Gemini topic-phrase error on server:", geminiErr);
      }
    }

    // Fallback options
    return res.json({
      topic: cleanTopic,
      phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
      providerUsed: "local-fallback",
      modelUsed: modelId,
    });
  } catch (err) {
    console.error("Error generating topic phrases:", err);
    return res.json({
      topic: (typeof req.body?.topic === "string" ? req.body.topic : "topic"),
      phrases: generateFallbackTopicPhrases(req.body?.topic, req.body?.userProfile?.language, req.body?.count || 5),
      providerUsed: "local-fallback",
      modelUsed: (req.body?.aiModelConfig && req.body?.aiModelConfig.modelId) || "ollama",
    });
  }
});


// Normalize & validate a parsed "phrases" array into { id, text, tag } items.
function normalizeTopicPhrases(rawPhrases) {
  if (!Array.isArray(rawPhrases) || rawPhrases.length === 0) return null;

  const cleaned = rawPhrases
    .filter((p) => p && typeof p.text === "string" && p.text.trim());

  if (cleaned.length === 0) return null;

  return cleaned.map((p, idx) => ({
    id: typeof p.id === "string" && p.id.trim() ? p.id : `tp-${Date.now()}-${idx}`,
    text: p.text.trim(),
    tag: typeof p.tag === "string" && p.tag.trim() ? p.tag.trim() : "Suggested",
  }));
}


// Local rule-based fallback topic phrases (always returns exactly `count` items,
// padding/repeating the templates if the requested count exceeds the base set).
function generateFallbackTopicPhrases(topic = "this topic", lang = "English", count = 5) {
  const t = (topic || "this topic").trim();
  const target = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

  let base;
  if (lang === "Hindi") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में बात करना है।`, tag: "प्रस्तावना" },
      { id: "tp-fb-2", text: `${t} में आपकी मेरी मदद कर सकते हैं?`, tag: "निवेदन" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा कठिन लगा।`, tag: "चिंता" },
      { id: "tp-fb-4", text: `${t} के बारे में हम बाद में बात करेंगे।`, tag: "योजना" },
      { id: "tp-fb-5", text: `${t} को सरल भाषा में समझा सकते हैं?`, tag: "स्पष्टीकरण" },
    ];
  } else if (lang === "Hinglish") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में थोड़ा बोलना है।`, tag: "ओपनिंग" },
      { id: "tp-fb-2", text: `${t} में थोड़ी हेल्प करोगे?`, tag: "रिक्वेस्ट" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा हार्ड लगा।`, tag: "कंसर्न" },
      { id: "tp-fb-4", text: `${t} के बारे में बाद में बात करते हैं।`, tag: "प्लान" },
      { id: "tp-fb-5", text: `${t} को सरल तरीके से समझाओगे?`, tag: "क्लैरिफाई" },
    ];
  } else {
    base = [
      { id: "tp-fb-1", text: `I'd like to talk about ${t}.`, tag: "Opening" },
      { id: "tp-fb-2", text: `Can you help me with ${t}?`, tag: "Request" },
      { id: "tp-fb-3", text: `I found ${t} difficult.`, tag: "Concern" },
      { id: "tp-fb-4", text: `Let's discuss ${t} later.`, tag: "Schedule" },
      { id: "tp-fb-5", text: `Can you explain ${t} simply?`, tag: "Clarify" },
    ];
  }

  const result = base.slice(0, target);
  let i = 0;
  while (result.length < target && base.length > 0) {
    const src = base[i % base.length];
    result.push({ ...src, id: `${src.id}-r${i}` });
    i++;
  }
  return result;
}

// 3. ElevenLabs Voices proxy
app.post("/api/elevenlabs/voices", async (req, res) => {
  try {
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;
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
  } catch (err) {
    console.error("ElevenLabs voices fetch error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// 4. ElevenLabs TTS Proxy
app.post("/api/elevenlabs/tts", async (req, res) => {
  try {
    const { text, voiceId } = req.body;
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;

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
  } catch (err) {
    console.error("ElevenLabs TTS handler error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});


// 2D. Family View "Things I might want to say" — topic phrase engine.
app.post("/api/generate-topic-phrases", async (req, res) => {
  try {
    const { topic, userProfile, count = 5, aiModelConfig } = req.body;

    // Validate topic is a non-empty string
    if (typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ ok: false, error: "topic is required and must be a non-empty string" });
    }
    const cleanTopic = topic.trim();

    // Normalize the requested count but keep at least 5 phrases so the feature always works.
    const requestCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

    const targetLanguage = userProfile?.language || "English";
    const provider = aiModelConfig?.provider || "gemini";
    const modelId = aiModelConfig?.modelId || DEFAULT_GEMINI_MODEL;
    const userGroqKey = aiModelConfig?.groqApiKey || (req.headers["x-groq-key"] || ((req as any).headers['x-groq-key'] as string));

    let languageInstruction = "";
    if (targetLanguage === "Hindi") {
      languageInstruction = "Generate ALL phrases strictly in HINDI using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else if (targetLanguage === "Hinglish") {
      languageInstruction = "Generate ALL phrases strictly in HINGLISH using DEVANAGARI SCRIPT (देवनागरी लिपि).";
    } else {
      languageInstruction = "Generate all phrases in clear, natural English.";
    }

    const profileText = userProfile
      ? `
User Name: ${userProfile.name || "Alex"}
Target Language: ${targetLanguage}
Tone: ${userProfile.tone || "Warm & Natural"}
${userProfile.caregiverContext ? `Caregiver / Listener Context: ${userProfile.caregiverContext}` : ""}
${userProfile.communicationStyleSummary ? `Communication Style Profile: ${userProfile.communicationStyleSummary}` : ""}
${userProfile.communicationStyleTraits && userProfile.communicationStyleTraits.length > 0 ? `Style Personality Traits: ${userProfile.communicationStyleTraits.join(", ")}` : ""}
`
      : `
User Name: Alex
Target Language: English
Tone: Warm & Natural`;

    const phrasesPrompt = `You are the Family-Topic phrase engine for "Shadow Speak AI". The user (who has speech difficulties) wants ${requestCount} natural, varied, ready-to-speak sentences the person "might want to SAY" about a given topic, spoken in the first person.

TOPIC FOR THIS REQUEST: "${cleanTopic}"

USER PROFILE & PREFERENCES:
${profileText}

${languageInstruction}

CRITICAL TASK:
Generate ${requestCount} distinct, natural, varied first-person phrases the user might want to say about the topic "${cleanTopic}".
1. Each phrase must be a complete, speakable sentence (1-14 words) in the target language script and respect the preferred tone.
2. Mix different intents across the ${requestCount} phrases: a question, an opinion/statement, a request or need, an emotion, and a suggestion.
3. Each phrase must have a short "tag" label (under 3 words) describing its intent.

Return ONLY valid JSON matching this schema:
{"phrases":[
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label"}
]}
`;

    const hasGroqKey = Boolean(userGroqKey || process.env.GROQ_API_KEY);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

    const resolvedGroqModel = (modelId && modelId.startsWith("llama")) ? modelId : (provider === "groq" ? (modelId && modelId.startsWith("gemini") ? DEFAULT_GROQ_MODEL : modelId || DEFAULT_GROQ_MODEL) : DEFAULT_GROQ_MODEL);

    // Ollama (local) handler
    if (provider === "ollama") {
      try {
        const ollamaBase = aiModelConfig?.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL;
        const ollamaModel = modelId || "llama3.1";
        const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]
}`;
        const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

        console.log(`[Ollama topic] base=${ollamaBase} model=${ollamaModel} topic="${cleanTopic}"`);

        const raw = await callOllamaChat(
          ollamaBase,
          ollamaModel,
          [
            { role: "system", content: systemMsg },
            { role: "user", content: userMsg }
          ],
          0.7,
          992
        );

        try {
          const parsed = extractJsonFromText(raw);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "ollama", modelUsed: ollamaModel });
          }
          console.warn("[Ollama topic] too few 'phrases' parsed, falling back");
        } catch (jsonErr) {
          console.warn("[Ollama topic] JSON parse failed, falling back:", jsonErr?.message || jsonErr);
        }
      } catch (ollamaErr) {
        console.error("[Ollama topic] error:", ollamaErr?.message || ollamaErr);
      }

      return res.json({
        topic: cleanTopic,
        phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
        providerUsed: "local-fallback",
        modelUsed: (aiModelConfig && aiModelConfig.modelId) || "ollama",
        ollamaError: true,
      });
    }

    // Groq handler
    if (provider === "groq" || modelId.startsWith("llama") || (!hasGeminiKey && hasGroqKey)) {
      const groqKey = userGroqKey || process.env.GROQ_API_KEY;
      if (groqKey) {
        try {
          const systemMsg = `You are the Family-Topic phrase engine for "Shadow Speak AI". You must respond with a valid JSON object matching this schema:\n{
  "phrases": [
    { "id": "tp1", "text": "First-person sentence about the topic", "tag": "Short Label" }
  ]
}`;
          const userMsg = `${phrasesPrompt}\n\nIMPORTANT: Return ONLY a valid JSON object with the "phrases" array containing exactly ${requestCount} items.`;

          const parsed = await callGroqChatOnServer(
            groqKey,
            resolvedGroqModel,
            [
              { role: "system", content: systemMsg },
              { role: "user", content: userMsg }
            ],
            0.7
          );

          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "groq", modelUsed: modelId });
          }
        } catch (groqErr) {
          console.error("Groq topic-phrase error on server:", groqErr);
        }
      }
    }

    // Gemini handler (Default / Fallback)
    const ai = getGeminiClient();
    if (ai) {
      try {
        const geminiModel = modelId && modelId.startsWith("gemini") ? modelId : DEFAULT_GEMINI_MODEL;
        const response = await ai.models.generateContent({
          model: geminiModel,
          contents: phrasesPrompt,
          config: {
            responseMimeType: "application/json",
          }
        });

        const jsonText = response.text;
        if (jsonText) {
          const parsed = JSON.parse(jsonText);
          const topics = normalizeTopicPhrases(parsed?.phrases);
          if (topics && topics.length >= requestCount) {
            return res.json({ topic: cleanTopic, phrases: topics, providerUsed: "gemini", modelUsed: geminiModel });
          }
        }
      } catch (geminiErr) {
        console.error("Gemini topic-phrase error on server:", geminiErr);
      }
    }

    // Fallback options (if no API key is set for any provider)
    return res.json({
      topic: cleanTopic,
      phrases: generateFallbackTopicPhrases(cleanTopic, targetLanguage, requestCount),
      providerUsed: "local-fallback",
      modelUsed: modelId,
    });
  } catch (err) {
    console.error("Error generating topics:", err);
    return res.json({
      topic: (typeof req.body?.topic === "string" ? req.body.topic : "topic"),
      phrases: generateFallbackTopicPhrases(req.body?.topic, req.body?.userProfile?.language, req.body?.count || 5),
      providerUsed: "local-fallback",
      modelUsed: (req.body?.aiModelConfig && req.body?.aiModelConfig.modelId) || "ollama",
    });
  }
});


// Normalize & validate a parsed "phrases" array into { id, text, tag } items.
function normalizeTopicPhrases(rawPhrases) {
  if (!Array.isArray(rawPhrases) || rawPhrases.length === 0) return null;

  const cleaned = rawPhrases
    .filter((p) => p && typeof p.text === "string" && p.text.trim());

  if (cleaned.length === 0) return null;

  return cleaned.map((p, idx) => ({
    id: typeof p.id === "string" && p.id.trim() ? p.id : `tp-${Date.now()}-${idx}`,
    text: p.text.trim(),
    tag: typeof p.tag === "string" && p.tag.trim() ? p.tag.trim() : "Suggested",
  }));
}


// Local rule-based fallback topic phrases (always returns exactly `count` items,
// padding/repeating the templates if the requested count exceeds the base set).
function generateFallbackTopicPhrases(topic = "this topic", lang = "English", count = 5) {
  const t = (topic || "this topic").trim();
  const target = Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;

  let base;
  if (lang === "Hindi") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में बात करना है।`, tag: "प्रस्तावना" },
      { id: "tp-fb-2", text: `${t} में आपकी मेरी मदद कर सकते हैं?`, tag: "निवेदन" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा कठिन लगा।`, tag: "चिंता" },
      { id: "tp-fb-4", text: `${t} के बारे में हम बाद में बात करेंगे।`, tag: "योजना" },
      { id: "tp-fb-5", text: `${t} को सरल भाषा में समझा सकते हैं?`, tag: "स्पष्टीकरण" },
    ];
  } else if (lang === "Hinglish") {
    base = [
      { id: "tp-fb-1", text: `मुझे ${t} के बारे में थोड़ा बोलना है।`, tag: "ओपनिंग" },
      { id: "tp-fb-2", text: `${t} में थोड़ी हेल्प करोगे?`, tag: "रिक्वेस्ट" },
      { id: "tp-fb-3", text: `मुझे ${t} थोड़ा हार्ड लगा।`, tag: "कंसर्न" },
      { id: "tp-fb-4", text: `${t} के बारे में बाद में बात करते हैं।`, tag: "प्लान" },
      { id: "tp-fb-5", text: `${t} को सरल तरीके से समझाओगे?`, tag: "क्लैरिफाई" },
    ];
  } else {
    base = [
      { id: "tp-fb-1", text: `I'd like to talk about ${t}.`, tag: "Opening" },
      { id: "tp-fb-2", text: `Can you help me with ${t}?`, tag: "Request" },
      { id: "tp-fb-3", text: `I found ${t} difficult.`, tag: "Concern" },
      { id: "tp-fb-4", text: `Let's discuss ${t} later.`, tag: "Schedule" },
      { id: "tp-fb-5", text: `Can you explain ${t} simply?`, tag: "Clarify" },
    ];
  }

  const result = base.slice(0, target);
  let i = 0;
  while (result.length < target && base.length > 0) {
    const src = base[i % base.length];
    result.push({ ...src, id: `${src.id}-r${i}` });
    i++;
  }
  return result;
}

// 3. ElevenLabs Voices proxy
app.post("/api/elevenlabs/voices", async (req, res) => {
  try {
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;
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
  } catch (err) {
    console.error("ElevenLabs voices fetch error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});

// 4. ElevenLabs TTS Proxy
app.post("/api/elevenlabs/tts", async (req, res) => {
  try {
    const { text, voiceId } = req.body;
    const apiKey = req.headers['x-elevenlabs-key'] || req.body?.apiKey || process.env.ELEVENLABS_API_KEY;

    if (!apiKey) {
      return res.status(400).json({ error: "ElevenLabs API key is required" });
    }

    if (!text) {
      return res.status(400).json({ error: "Text parameter is required" });
    }

    const targetVoiceId = voiceId || "21m00Tcm4TlvDq8ikWAM"; 

    const elevenRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${targetVoiceId}`, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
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
  } catch (err) {
    console.error("ElevenLabs TTS handler error:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
});


// Start server logic
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    // Simplified Vite logic stub, assuming TSX setup works
    console.log("Starting development server in proxy mode...");
  } else {
    const distPath = path.join(currentDirName, "dist");
    console.log(`Serving static files from ${distPath}`);
    // Simplified static file logic stub
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Shadow Speak AI Server listening on http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;
