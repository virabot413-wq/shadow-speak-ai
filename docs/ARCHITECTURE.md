# ShadowSpeak AI Architecture

## Overview

ShadowSpeak AI is a React and TypeScript client backed by an Express server. The client owns the communication workflow and local profile state. AI requests can run through the server API or directly from the browser when a provider key is configured in Settings.

## Runtime Flow

1. The user creates or selects a profile in the onboarding or settings view.
2. `SpeechRecognitionService` captures an incoming speaker's words and sends transcript updates to `App.tsx`.
3. `App.tsx` stores the transcript and requests predicted responses.
4. The app selects a direct provider call or a server route based on the configured provider and available key.
5. The response service parses the provider JSON and returns normalized `PredictedResponse` objects.
6. The user selects a response, optionally opens expanded variations, and sends the final text to the speech output service.

## Main Modules

- `src/App.tsx`: Coordinates navigation, profiles, transcript state, predictions, history, and speech output.
- `src/lib/speechServices.ts`: Wraps browser speech recognition, browser speech synthesis, and ElevenLabs output.
- `src/lib/clientAiService.ts`: Handles direct Gemini and Groq requests, JSON extraction, and local fallback responses.
- `server.ts`: Provides `/api/health`, `/api/predict-responses`, and `/api/expand-response` for server-side AI calls.
- `src/data/quickNeeds.ts`: Defines quick communication options and simulated conversation scenarios.
- `src/data/communicationStyleQuestions.ts`: Defines the communication-style assessment and summary generation.
- `src/types.ts`: Defines shared profile, response, transcript, and configuration contracts.

## API Routes

### `GET /api/health`

Returns server status and whether server-side Gemini, Groq, and ElevenLabs credentials are available.

### `POST /api/predict-responses`

Accepts a transcript, user profile, AI configuration, and recent conversation history. Returns a normalized list of short response choices.

### `POST /api/expand-response`

Accepts a selected response and its conversation context. Returns four longer variations that preserve the selected intent.

## State and Storage

The application persists profiles, voice configuration, AI configuration, eye-gaze mode, and conversation history in `localStorage`. Conversation history is namespaced by profile name. Changes to the profile model should preserve compatibility with existing stored JSON or provide a migration/default path.

## Adding a Provider

1. Extend the provider and configuration types in `src/types.ts`.
2. Add the direct client implementation in `src/lib/clientAiService.ts`.
3. Add the matching server implementation in `server.ts`.
4. Normalize the provider response into the existing response shape.
5. Add configuration controls to both settings surfaces if the provider is user-configurable.
6. Verify missing-key behavior falls back to local responses without blocking the communication workflow.

## Development Checks

```bash
npm run lint
npm run build
```

Microphone and speech output behavior should also be checked in a browser with permission prompts enabled.