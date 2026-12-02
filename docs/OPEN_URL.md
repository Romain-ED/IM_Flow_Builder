# open_url: technical manual

`open_url` is an action a scenario attaches to a button. Its `target` field sets what happens on tap:

| `target` | On tap |
|---|---|
| omitted | Shows the simulated notice (`ExternalActionModal`). Nothing opens. |
| `external` | Opens a new browser tab with `window.open(href, '_blank', 'noopener,noreferrer')`. |
| `in_app` | Loads the page in a sheet inside the phone (`WebSheet`). |

For authoring rules and examples, see the `open_url` section in [SCENARIO_AUTHORING_GUIDE.md](SCENARIO_AUTHORING_GUIDE.md).

## Authoring

```yaml
messages:
  - type: suggested_actions
    actions:
      - type: open_url
        label: View plans
        url: "https://example.com/plans?id={{customerId}}"
        target: in_app
```

`suggested_actions`, `rich_card`, and carousel card buttons accept the same action schema. Node-level `actions:` accepts only navigation choices. An `open_url` placed there loses its `type` and `url` and is treated as a choice.

## How a tap runs

1. `ActionButton.tsx` calls `handleAction(action)` on the store.
2. `handleAction` in `src/store/slices/interactionSlice.ts` returns early when a Live session is active, no flow is loaded, or no node is current.
3. If `target` is set, the handler calls `safeWebUrl(action.url)` from `src/engine/openUrl.ts`. That function parses the URL with `new URL` and accepts only `http:` and `https:`.
   - If the check fails, the handler shows a "Link blocked" toast, records no event, and stops.
   - For `external`, it calls `window.open` synchronously inside the click.
   - For either target, it appends an `external_action` event. For `in_app`, it also sets `webSheetUrl`.
4. Without `target`, the handler sets `externalActionModal`, which shows the simulated notice.
5. `WebSheet.tsx`, mounted in `PhoneScreen.tsx`, renders while `webSheetUrl` is set. The iframe uses `sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"` and `referrerPolicy="no-referrer"`, so the page has no same-origin access. "Open in browser" calls the same `window.open` pattern. Close calls `closeWebSheet`.
6. `restart` and `back` in `slices/playbackSlice.ts` clear `webSheetUrl`.

The scheme check runs after `{{variable}}` substitution, because `ConversationEngine` interpolates each message before it reaches the store. Load-time validation does not check the scheme, so a `javascript:` URL loads and is blocked only when tapped.

## Live RCS

While a Live session is active, `handleAction` returns early and the sheet is hidden. `target` never reaches Vonage. The mappers in `src/live/rcsPreflight.ts`, `server/liveDemo.ts`, and `server/vonageRcs.ts` send the URL as a plain RCS `open_url`, and the recipient's phone opens it.

## Files

- `src/schema/messages.ts`: the `target` enum on `open_url`.
- `src/engine/openUrl.ts`: `safeWebUrl`.
- `src/store/slices/interactionSlice.ts`: the `target` branch in `handleAction`.
- `src/components/phone/WebSheet.tsx` and `PhoneScreen.tsx`: the sheet and where it is mounted.
- `src/store/storeTypes.ts`, `simulatorStore.ts`, `slices/uiSlice.ts`, and `slices/playbackSlice.ts`: `webSheetUrl`, `closeWebSheet`, and the resets.
- Tests: `src/engine/openUrl.test.ts`, `src/store/openUrlTarget.test.ts`, and `src/components/phone/WebSheet.test.tsx`.

## Gotchas

- Keep `window.open` synchronous inside the click. If it runs after an `await` or a timer, popup blockers stop it.
- Always pass the URL through `safeWebUrl`. Never pass `action.url` straight to `window.open`.
- `in_app` shows a blank frame for sites that send `X-Frame-Options` or `frame-ancestors`. The simulator cannot detect that across origins. Pages that need a login or cookies also fail inside the sheet.
- In store tests, set `fastMode: true`. Otherwise the typing delays exceed the 1-second default timeout of `vi.waitFor`.

## Extending it

- **New target value:** add it to the enum in `src/schema/messages.ts` and add a branch in `handleAction`. Then update the authoring guide, the README, the changelog, and the tests, as CLAUDE.md requires.
- **Opening a URL from another control:** call `safeWebUrl`, then `window.open` inside the click handler.
- **Live RCS:** the adapter maps only `reply` and `open_url`. A new target stays simulator-only unless you add a mapping in the Live code.
