"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { matching } = require("../public/managed-tables.js");

const rows = [
  { name: "Máy 10", user: "Đặng An", proxies: ["Hà Nội", "Huế"], score: 125, range: [15, 30] },
  { name: "Máy 2", user: "Admin", proxies: ["Huế"], score: 20, range: [15, 20] },
  { name: "Máy 3", user: "Đặng An", proxies: [], score: null, range: [10, 60] },
];
const model = {
  rows,
  columns: [
    ["Tên", (x) => x.name],
    ["Điểm", (x) => x.score],
    ["Khoảng", (x) => x.range],
    ["Proxy", (x) => x.proxies],
  ],
  extra: (x) => x.user,
  filters: [
    { key: "owner", get: (x) => x.user },
    { key: "proxy", get: (x) => x.proxies },
    { key: "min", type: "min", get: (x) => x.score },
    { key: "max", type: "max", get: (x) => x.score },
  ],
};
const result = (state) =>
  matching(model, { q: "", owner: "", proxy: "", min: "", max: "", sort: -1, dir: 1, ...state }).map(
    (x) => x.name,
  );
test("search folds Vietnamese accents and combines terms with owner, proxy and numeric filters", () => {
  assert.deepEqual(result({ q: "DANG may ha noi", proxy: "Huế", owner: "Đặng An", min: "125", max: "125" }), [
    "Máy 10",
  ]);
  assert.deepEqual(result({ owner: "Admin", q: "dang" }), []);
  assert.deepEqual(result({ max: "20" }), ["Máy 2"]);
  assert.deepEqual(result({ min: "40", max: "20" }), []);
  assert.deepEqual(result({ q: "[.*" }), []);
});
test("table ordering handles numbers, missing values, natural names and range ties without mutating source", () => {
  assert.deepEqual(result({ sort: 1 }), ["Máy 2", "Máy 10", "Máy 3"]);
  assert.deepEqual(result({ sort: 1, dir: -1 }), ["Máy 10", "Máy 2", "Máy 3"]);
  assert.deepEqual(result({ sort: 0 }), ["Máy 2", "Máy 3", "Máy 10"]);
  assert.deepEqual(result({ sort: 2 }), ["Máy 3", "Máy 2", "Máy 10"]);
  assert.deepEqual(result({}), ["Máy 10", "Máy 2", "Máy 3"]);
});
