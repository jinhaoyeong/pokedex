/**
 * How a Poke Ball looks from the front while its lid swings back on a hinge.
 *
 * A half sphere seen from any side is a half circle closed by the ellipse of
 * its rim, so moving and flattening a few plain shapes draws the real thing.
 * Those are transforms, which keep running while the page is busy loading.
 * Lengths are in ball radii, and each shape is a box as big as the ball.
 */

/** Width of the ink line in ball radii: 0.26rem on a 4rem radius in boot-splash.css. */
const INK = 0.065;

const LID_ANGLE = 74;
const TILT_ANGLE = 18;
const STEPS = 30;

const sin = (degrees: number) => Math.sin((degrees * Math.PI) / 180);
const cos = (degrees: number) => Math.cos((degrees * Math.PI) / 180);

/** The lid springs a little past its resting angle, and the ball leans forward to show its inside. */
export function openingAngles(progress: number) {
  const swing = 1 - Math.exp(-4.4 * progress) * Math.cos(5.2 * progress);
  const lean = 1 - (1 - Math.min(1, progress / 0.6)) ** 3;
  const lid = LID_ANGLE * Math.max(0, swing);
  return { lid, tilt: Math.min(lid, TILT_ANGLE * lean) };
}

/** Where the lid's centre is and how open both rims look, for a lid and a lean in degrees. */
export function openingShape({ lid, tilt }: { lid: number; tilt: number }) {
  return {
    lidRise: sin(lid) * cos(tilt) + (1 - cos(lid)) * sin(tilt),
    lidRim: sin(lid - tilt),
    bowlRim: sin(tilt),
    buttonDrop: sin(tilt),
    buttonHeight: cos(tilt),
  };
}

/** Flattens a rim inside its ink line, which keeps its width all the way round. */
const insideInk = (open: number) => Math.max(0, open - INK) / (1 - INK);

const move = (radii: number) => `translateY(${(radii * 50).toFixed(2)}%)`;
const flatten = (scale: number) => `scaleY(${scale.toFixed(4)})`;

export type OpeningPart =
  | "lid"
  | "lid-ink"
  | "lid-rim"
  | "bowl-ink"
  | "bowl-rim"
  | "hinge"
  | "button";

/** One list of evenly spaced transforms for each moving part. */
export function openingKeyframes(): Record<OpeningPart, string[]> {
  const frames: Record<OpeningPart, string[]> = {
    lid: [],
    "lid-ink": [],
    "lid-rim": [],
    "bowl-ink": [],
    "bowl-rim": [],
    hinge: [],
    button: [],
  };
  for (let step = 0; step <= STEPS; step += 1) {
    const shape = openingShape(openingAngles(step / STEPS));
    frames.lid.push(move(-shape.lidRise));
    frames["lid-ink"].push(flatten(shape.lidRim));
    frames["lid-rim"].push(flatten(insideInk(shape.lidRim)));
    frames["bowl-ink"].push(flatten(shape.bowlRim));
    frames["bowl-rim"].push(flatten(insideInk(shape.bowlRim)));
    frames.hinge.push(move(-shape.bowlRim));
    frames.button.push(`${move(shape.buttonDrop)} ${flatten(shape.buttonHeight)}`);
  }
  return frames;
}
