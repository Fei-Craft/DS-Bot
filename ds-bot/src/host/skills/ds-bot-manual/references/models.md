# Models, providers and thinking

A provider supplies model access. Each DS Bot-model Bot has its own model and optional thinking level. Switching a model is different from signing in to a provider or switching to a local agent CLI.

Each Bot's profile is its own saved configuration, not a separate DSH installation profile. Model Bots use DSH's model service and agent loop; local agents use the CLI's model access and tools. Memory review, handoffs, the context steward, image readings, side chats and browser_task call the model service outside the agent loop. Web search/fetch and DeepSeek OCR, TTS and ASR also make direct service requests: do not tell users every request goes through DSH model routing.

## Steps

1. The user opens **Settings → Models → Providers** and then one provider to set its API key, endpoint, models (add, order, context window, max output, image input, reasoning levels) and retry policy. **Add a provider** adds a known provider or a **Custom API** endpoint.
2. Open **Settings → Bots**, select the Bot, then **Model** to choose its model and supported thinking level.
3. Use **Settings → Bot models** to review model choices across the team. **Settings → Usage** shows usage information.

In the standalone desktop app, the user can choose **Add a provider → ChatGPT Plan** (or open **ChatGPT Plan** once connected) and choose **Sign in with ChatGPT** to use their ChatGPT plan without an OpenAI API key. This requires OS-backed secure storage. If prompted, choose **Enable plan usage**, then select a model from **ChatGPT Plan** for the Bot. The user can refresh models or sign out on that provider's page.

Call `list_bot_models` for exact provider/model refs and supported thinking levels for models in use. Call `list_bots` to see the current assignment. Use `update_bot` with model or effort only for the user's requested choice. An empty effort returns to the model's default. Every Bot can change itself; a Main Bot can change another Bot.

For `create_bot`, if the user has not named a model, leave model out. The host chooses a usable team default or the creator's model. Do not silently select a more expensive model. Only the user moves a Bot between DS Bot models and a local CLI. Account sign-in stays in Settings.

In a Main Bot's private chat, connect API-key services directly on user request. Use `manage_gateway` to list providers first. For a listed official provider or API-key subscription, add its exact ID. For a custom upstream or relay, add a new ID with base_url and the appropriate protocol. Omit models to fetch the relay's list, or supply IDs for a service without a listing endpoint. Test the saved connection and use `list_bot_models` to verify the available refs. A new endpoint needs a new provider ID. Removing a gateway can delete its unshared managed key.

Use `manage_models` to list saved IDs, discover live IDs, add or remove individual IDs, or replace the full list. Refresh appends new IDs while keeping existing entries. Preserve models still in use. Use `update_bot` for a requested switch.

Use `manage_provider_key` for key status, set or clear. For add with a key, set with_key to true. For rotation, use set. First omit secret_ref, call `request_secret` with the exact returned name, purpose and delivery, then repeat the operation with the one-time handle in secret_ref. The secure card binds the key to the displayed destination. Keep plaintext out of chat. Shared credentials and endpoint edits belong in Settings.

## Problems

- A model ref must exist in the current catalog. Do not guess provider names.
- Missing credentials are not fixed by repeating the same request. Ask the user to configure the provider securely.
- Thinking levels differ by model. Do not send an unsupported effort value.
- Changing models does not give a text-only model image support. Explain when a screenshot or scanned document needs an image-capable model. If the model does take images, the user can turn on **Images** for it on its provider's page.
- Local agents use the CLI's own model access and tool behavior. Check **Local agents**, not just the shared model list.

Sources: README.md (Bot, Local agents); src/host/tools.js (list_bot_models, create_bot, update_bot); src/client/settings.js, providers-page.js, model-editor.js, bot-models-page.js, bot-settings.js; docs/plans/2026-11-13-bot-models.md.
