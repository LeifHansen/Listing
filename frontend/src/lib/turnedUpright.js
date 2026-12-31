// The photo pass turns a photo whose ITEM lay sideways or on its head — a
// vision model's call, not the seller's (backend/services/orient.py). When it
// does, say so: a turn nobody asked for and nobody saw happen reads as the
// upload mangling the photo, and a wrong one is put right in the studio
// (tap the photo: Rotate, or Restore original) — but only if the seller
// knows to look. The message used to send them to a ↻ button on the tile,
// which the tile no longer has. Null when nothing was turned, so a pile of
// upright photos says nothing.
export function turnedUprightMessage(results) {
  const turned = (results || []).filter((r) => r && r.rotated);
  if (!turned.length) return null;
  const n = turned.length;
  return `Turned ${n === 1 ? "1 photo" : `${n} photos`} upright. Not right? `
    + "Tap the photo and use Rotate, or Restore original, in the studio.";
}
