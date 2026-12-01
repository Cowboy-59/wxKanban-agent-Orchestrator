// Proof fixture for JS/TS symbol extraction (SCOPE-162 / SPEC-162 FR-002).
//
// A small project with every declaration kind, a local call, a named import, a default import,
// a namespace import, extends and implements, and a call that only a name can link. Every
// expected entry names its line. The TypeScript run must yield all of them with the labels
// given; the regex fallback must yield the same entries, all Likely.
//
// The sample code holds no table, route or env names, so the Change Impact engine (which reads
// every .mjs in the kit) finds nothing in it to link to a project's real code.

// [SCOPE 162 / T004] BEGIN — JS/TS symbol proof fixture: files, expected entries and edges
export const tsFixture = {
  name: 'ts-symbols',
  files: {
    'src/shapes.ts': [
      'export interface Shape {',
      '  area(): number;',
      '}',
      'export interface Named extends Shape {',
      '  name: string;',
      '}',
      "export type Unit = 'cm' | 'in';",
      'export enum Color { Red, Blue }',
      'export const SCALE = 2;',
      'export function scale(n: number): number {',
      '  return n * SCALE;',
      '}',
      'export class Square implements Named {',
      "  name = 'square';",
      '  constructor(private side: number) {}',
      '  area(): number {',
      '    return scale(this.side) * this.side;',
      '  }',
      '}',
      'export default function makeSquare(side: number): Square {',
      '  return new Square(side);',
      '}',
      '',
    ].join('\n'),
    'src/util.ts': ['export function helper(x: number): number {', '  return x + 1;', '}', ''].join('\n'),
    'src/app.ts': [
      "import { scale, Square } from './shapes';",
      "import * as util from './util';",
      "import makeSquare from './shapes';",
      '',
      'export class BigSquare extends Square {',
      '  grow(): number {',
      '    return scale(this.area()) + util.helper(1);',
      '  }',
      '}',
      'export const build = (n: number) => makeSquare(n);',
      'export function report(): string {',
      '  return format(build(2).area());',
      '}',
      'function format(n: number): string {',
      '  return String(n);',
      '}',
      '',
    ].join('\n'),
    'src/other.ts': ['export function twice(n: number): number {', '  return scale(n) * 2;', '}', ''].join('\n'),
  },
  /** Every entry, by path, name, kind and line. */
  entries: [
    { path: 'src/shapes.ts', name: 'Shape', kind: 'interface', line: 1 },
    { path: 'src/shapes.ts', name: 'Named', kind: 'interface', line: 4 },
    { path: 'src/shapes.ts', name: 'Unit', kind: 'type', line: 7 },
    { path: 'src/shapes.ts', name: 'Color', kind: 'enum', line: 8 },
    { path: 'src/shapes.ts', name: 'SCALE', kind: 'const', line: 9 },
    { path: 'src/shapes.ts', name: 'scale', kind: 'function', line: 10 },
    { path: 'src/shapes.ts', name: 'Square', kind: 'class', line: 13 },
    { path: 'src/shapes.ts', name: 'Square.area', kind: 'method', line: 16 },
    { path: 'src/shapes.ts', name: 'makeSquare', kind: 'function', line: 20 },
    { path: 'src/util.ts', name: 'helper', kind: 'function', line: 1 },
    { path: 'src/app.ts', name: 'BigSquare', kind: 'class', line: 5 },
    { path: 'src/app.ts', name: 'BigSquare.grow', kind: 'method', line: 6 },
    { path: 'src/app.ts', name: 'build', kind: 'function', line: 10 },
    { path: 'src/app.ts', name: 'report', kind: 'function', line: 11 },
    { path: 'src/app.ts', name: 'format', kind: 'function', line: 14 },
    { path: 'src/other.ts', name: 'twice', kind: 'function', line: 1 },
  ],
  /** Every edge as from → to (path#name), with the label the TypeScript run must give it. */
  edges: [
    { from: 'src/shapes.ts#Named', to: 'src/shapes.ts#Shape', kind: 'extends', label: 'Confirmed' },
    { from: 'src/shapes.ts#Square', to: 'src/shapes.ts#Named', kind: 'implements', label: 'Confirmed' },
    { from: 'src/shapes.ts#Square.area', to: 'src/shapes.ts#scale', kind: 'calls', label: 'Confirmed' },
    { from: 'src/shapes.ts#makeSquare', to: 'src/shapes.ts#Square', kind: 'calls', label: 'Confirmed' },
    { from: 'src/app.ts#BigSquare', to: 'src/shapes.ts#Square', kind: 'extends', label: 'Confirmed' },
    { from: 'src/app.ts#BigSquare.grow', to: 'src/shapes.ts#scale', kind: 'calls', label: 'Confirmed' },
    { from: 'src/app.ts#BigSquare.grow', to: 'src/util.ts#helper', kind: 'calls', label: 'Confirmed' },
    { from: 'src/app.ts#BigSquare.grow', to: 'src/shapes.ts#Square.area', kind: 'calls', label: 'Likely' },
    { from: 'src/app.ts#build', to: 'src/shapes.ts#makeSquare', kind: 'calls', label: 'Confirmed' },
    { from: 'src/app.ts#report', to: 'src/app.ts#format', kind: 'calls', label: 'Confirmed' },
    { from: 'src/app.ts#report', to: 'src/app.ts#build', kind: 'calls', label: 'Confirmed' },
    // `build(2).area()` calls a method of an untyped value: matched by name only.
    { from: 'src/app.ts#report', to: 'src/shapes.ts#Square.area', kind: 'calls', label: 'Likely' },
    { from: 'src/other.ts#twice', to: 'src/shapes.ts#scale', kind: 'calls', label: 'Likely' },
  ],
};
// [SCOPE 162 / T004] END
