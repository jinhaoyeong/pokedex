import assert from "node:assert/strict";
import test from "node:test";

import { openingAngles, openingKeyframes, openingShape } from "../src/lib/pokeball-opening";

const steps = Array.from({ length: 101 }, (_, step) => step / 100);

test("the lid stays on its hinge at the back of the bowl the whole way", () => {
  for (const progress of steps) {
    const shape = openingShape(openingAngles(progress));
    assert.ok(Math.abs(shape.lidRise - shape.lidRim - shape.bowlRim) < 1e-9, `at ${progress}`);
    assert.ok(shape.lidRim >= -1e-9, `the lid never turns inside out, at ${progress}`);
  }
});

test("the ball starts shut and ends open, a little past which it springs", () => {
  assert.deepEqual(openingAngles(0), { lid: 0, tilt: 0 });
  const lids = steps.map((progress) => openingAngles(progress).lid);
  assert.ok(Math.max(...lids) > lids[100] && Math.max(...lids) < 90);
  assert.ok(lids[100] > 70);

  const frames = openingKeyframes();
  assert.equal(frames.lid[0], "translateY(0.00%)");
  assert.equal(frames["lid-ink"][0], "scaleY(0.0000)");
  assert.equal(new Set(Object.values(frames).map((list) => list.length)).size, 1);
});
