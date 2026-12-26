// node --test tests/eq.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../custom_components/homecine/frontend/eq.js", import.meta.url));
const { gainPlage } = await import(`data:text/javascript;base64,${source.toString("base64")}`);

const db = (type, de, a, f, gain = 0) => 20 * Math.log10(gainPlage(
  { "@EQtype": type, "@freq": String(de), "@freq2": String(a), "@dblevel": String(gain) }, f, 48000));
const proche = (vu, voulu) => assert.ok(Math.abs(vu - voulu) < 0.05, `${vu} au lieu de ${voulu}`);

test("plage gain : tout dedans, la moitié aux bornes, rien dehors", () => {
  proche(db("7", 200, 2000, 630, 6), 6);
  proche(db("7", 200, 2000, 200, 6), 3);
  proche(db("7", 200, 2000, 2000, 6), 3);
  proche(db("7", 200, 2000, 20, 6), 0);
  proche(db("7", 0, 60, 20, -6), -6);
});

test("passe-bande : -3 dB aux bornes, coupé dehors", () => {
  proche(db("2", 200, 2000, 630), 0);
  proche(db("2", 200, 2000, 200), -3.01);
  proche(db("2", 0, 60, 60), -3.01);
  proche(db("2", 1000, 20000, 1000), -3.01);
  assert.ok(db("2", 0, 60, 1000) < -90);
});

test("tout le spectre, et plage à l'envers", () => {
  assert.equal(db("2", 0, 20000, 1000), 0);
  proche(db("7", 0, 20000, 1000, 6), 6);
  assert.equal(db("7", 60, 20, 40, 6), 0);
});
