# ShadowSpeak AI

ShadowSpeak AI is a real-time augmentative and alternative communication (AAC) assistant for people with speech difficulties. It listens for incoming conversation, suggests concise responses, and can speak a selected response using browser speech synthesis or ElevenLabs.

## Features

- Ambient speech recognition with editable transcripts
- Context-aware response predictions from Gemini or Groq
- Expanded response options for more detailed communication
- Quick needs for common requests such as hydration, rest, and comfort
- Voice output through Web Speech or ElevenLabs
- English, Hindi, and Hinglish response support
- Communication-style questionnaire and saved user profiles
- Optional eye-gaze-friendly selection mode
- Conversation history stored locally per profile

## Requirements

- Node.js 18 or newer
- A Gemini or Groq API key for live AI predictions
- A browser that supports microphone access and Web Speech APIs when using browser speech features

## Run Locally

```bash
npm install
npm run dev
```

The development server serves the Vite application and API routes. Open the local URL printed by the command.

## Configuration

Create a `.env` file for server-side configuration:

```env
GEMINI_API_KEY=your_gemini_key
GEMINI_MODEL=gemini-3.6-flash
GROQ_API_KEY=your_groq_key
GROQ_MODEL=llama-3.3-70b-versatile
PORT=3000
```

API keys can also be configured in the app's settings for direct client-side generation. Treat client-side keys as exposed to the browser and use keys with appropriate restrictions.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server with `tsx` |
| `npm run build` | Build the frontend and bundle the server |
| `npm run start` | Start the bundled production server |
| `npm run preview` | Preview the Vite production build |
| `npm run lint` | Run the TypeScript compiler without emitting files |
| `npm run clean` | Remove generated build output |

## Project Structure

```text
src/
  App.tsx                 Application state and navigation
  components/             Dashboard, onboarding, settings, and response UI
  data/                   Quick needs and communication-style question data
  lib/
    clientAiService.ts    Direct AI calls and local fallbacks
    speechServices.ts     Speech recognition and text-to-speech adapters
  types.ts                Shared TypeScript models
server.ts                 Express API and server-side AI routes
api/index.ts              Deployment entry point
docs/ARCHITECTURE.md      Runtime flow and extension notes
```

## Privacy Notes

Conversation history and profiles are stored in browser local storage. When an AI provider is enabled, transcript and profile context are sent to that provider to generate suggestions. Do not enter information that should not be processed by the configured provider.

## Documentation

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the request flow, storage behavior, and guidance for extending the app.
