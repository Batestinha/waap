#!/usr/bin/env node
'use strict';
/**
 * Writes material-icons.json: every filled Material icon (the default style of @mui/icons-material, no
 * Outlined/Rounded/Sharp/TwoTone variant) as its SVG children for a 24x24 viewBox. The host shares one frozen catalog across plugins.
 *
 *   node build-icon-catalog.cjs <path to node_modules/@mui/icons-material>
 *
 * Each icon module is evaluated with stand-ins for React and createSvgIcon, which only record the elements.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = process.argv[2];
if (!source) throw new Error('usage: build-icon-catalog.cjs <node_modules/@mui/icons-material>');
const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
const VARIANT = /(Outlined|Rounded|Sharp|TwoTone)$/;

function elements(name) {
  const code = fs.readFileSync(path.join(source, `${name}.js`), 'utf8');
  const stubs = {
    '@babel/runtime/helpers/interopRequireDefault': { default: (m) => (m && m.__esModule ? m : { default: m }) },
    // A few brand icons import React itself; they still build their shapes with jsx and createSvgIcon.
    '@babel/runtime/helpers/interopRequireWildcard': { default: (m) => m },
    react: {},
    './utils/createSvgIcon': { __esModule: true, default: (children) => ({ children }) },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
  };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: (id) => {
    if (!(id in stubs)) throw new Error(`${name}: unexpected require ${id}`);
    return stubs[id];
  } }, { filename: `${name}.js` });
  return module.exports.default.children;
}

const attribute = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function markup(node) {
  if (Array.isArray(node)) return node.map(markup).join('');
  if (!node || typeof node !== 'object') return '';
  const { children, ...attributes } = node.props || {};
  // A React fragment (its type isn't an element name) only groups its children.
  if (typeof node.type !== 'string') return children ? markup(children) : '';
  const text = Object.entries(attributes).map(([key, value]) => ` ${attribute(key)}="${escape(value)}"`).join('');
  return `<${node.type}${text}>${children ? markup(children) : ''}</${node.type}>`;
}

const names = fs.readdirSync(source)
  .filter((file) => /^[A-Z0-9][A-Za-z0-9]*\.js$/.test(file))
  .map((file) => file.slice(0, -3))
  .filter((name) => !VARIANT.test(name))
  .sort();
const icons = {};
for (const name of names) icons[name] = markup(elements(name));
const out = path.join(__dirname, 'material-icons.json');
fs.writeFileSync(out, JSON.stringify({ source: `${pkg.name}@${pkg.version}`, license: pkg.license, viewBox: '0 0 24 24', icons }) + '\n');
console.log(`wrote ${Object.keys(icons).length} icons from ${pkg.name}@${pkg.version} to ${path.relative(process.cwd(), out)}`);
