# Thryft Shop mobile illustration kit

16 original, transparent, text-free illustrations based on the existing Thryft Shop golden price-tag mascot. They supplement the existing logo, icons, splash screens and five core mascot images; none of those assets are replaced.

## Files

- Design masters: `frontend/assets/thryft-shop-brand-assets/mobile/*.png`, individual 627 × 627 RGBA.
- App-ready versions: `frontend/public/brand/mobile/*.webp`, individual 512 × 512 RGBA, same aspect ratio and transparency.
- Machine-readable placement map: `frontend/assets/thryft-shop-brand-assets/mobile/asset-map.json`.
- Optional reduced-motion-aware CSS: `frontend/public/brand/mobile/mobile-illustrations.css`.

The artwork is intentionally text-free. Localize UI copy in the application, and use a heading, visible status and actionable error instructions rather than relying on the illustrations for meaning. If the graphic is redundant with visible copy, use `alt=""`.

| Filename (WebP and PNG) | Recommended placement |
| --- | --- |
| `onboarding-capture` | Onboarding: capture or import product photos. |
| `onboarding-identify` | Onboarding: AI drafts an item listing. |
| `onboarding-publish` | Onboarding: review and publish to a connected marketplace. |
| `empty-inventory` | Inventory has no items. |
| `empty-drafts` | Draft list is empty. |
| `empty-search` | Search or filters have no matches. |
| `empty-messages` | Buyer inbox has no messages. |
| `offline` | Network is unavailable; show recoverable status without promising offline functionality. |
| `connection-error` | Marketplace connection failed or needs attention. |
| `camera-permission` | Camera access was denied or is unavailable; accompany with actionable permission guidance. |
| `processing-identification` | AI item identification is in progress. |
| `processing-price-research` | Comparable price research is in progress. |
| `processing-background-removal` | Background removal is in progress. |
| `success-published` | Show only after verified successful publishing. |
| `success-bulk-complete` | Show only when the batch completes successfully, with separate partial-failure treatment. |
| `success-marketplace-connected` | Show only after a successful verified connection. |

## Implementation

Use the 512px WebP versions only in the running app. Keep PNGs outside the public directory for future brand work. Use `object-fit: contain`; no cropping or extra background tile is needed. Most empty/error/processing states need only a 112–144 CSS px illustration, onboarding can go up to 240px. Let the content reflow with large text, and prioritize actual functionality and instructions over decorative art.

Example:
```jsx
<img
  src="/brand/mobile/empty-inventory.webp"
  alt=""
  width={144}
  height={144}
  className="object-contain"
  loading="lazy"
  decoding="async"
/>
<h2>No inventory yet</h2>
<p>Add photos to start your first listing.</p>
```

For CSS animations, load the provided stylesheet from the native bundle (or integrate its rules into tokens.css), then use the `thryft-mobile-asset` class and the optional `--processing`, `--success`, or `--onboarding` modifiers. Processing motion is finite and has a static fallback. The animation never substitutes for genuine progress or success status; respect reduced motion.

Use success art only for confirmed backend outcomes, not a timed-out or unknown publish. The permission/connection artwork is decorative and must always be accompanied by actionable UI. The offline art is not a claim that every feature works offline.

App Store and Google Play screenshots must be captured from the final polished release builds rather than generated mockups. This kit does not replace store screenshots or change app functionality by itself.
