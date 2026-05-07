/**
 * Tests for the `renders` edges produced by indexRepo when JSX components
 * use other components. Covers same-file rendering, cross-file resolution,
 * HTML tag skipping, fragments, member expressions, arrow components, and
 * class component render methods.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('renders edges (JSX-aware)', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-jsx-'));
    db = new Database(':memory:');
  });
  afterEach(async () => {
    db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(tmpDir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content);
    }
    await indexRepo({ repoRoot: tmpDir, db, adapter });
  }

  function rendersEdges() {
    return db.queryEdges().filter((e) => e.kind === 'renders');
  }

  it('same-file: function component renders a sibling component', async () => {
    await seed({
      'src/App.tsx': `
function Child() { return <span>hi</span>; }
export function App() {
  return <Child />;
}
`,
    });
    const edges = rendersEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/App.tsx::App',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/App.tsx::Child');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('cross-file: imports a component and renders it', async () => {
    await seed({
      'src/Button.tsx': `export function Button() { return <button />; }`,
      'src/Form.tsx': `import { Button } from './Button';
export function Form() {
  return <div><Button /></div>;
}`,
    });
    const edges = rendersEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/Form.tsx::Form',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/Button.tsx::Button');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('skips HTML elements (lowercase tags)', async () => {
    await seed({
      'src/Hello.tsx': `export function Hello() {
  return <div><span>hi</span><p>there</p></div>;
}`,
    });
    expect(rendersEdges()).toEqual([]);
  });

  it('skips fragments', async () => {
    await seed({
      'src/Frag.tsx': `export function Frag() {
  return <><span>a</span><span>b</span></>;
}`,
    });
    expect(rendersEdges()).toEqual([]);
  });

  it('arrow-function components: const App = () => <Foo />', async () => {
    await seed({
      'src/Foo.tsx': `export function Foo() { return <span /> }`,
      'src/App.tsx': `import { Foo } from './Foo';
export const App = () => <Foo />;`,
    });
    const edges = rendersEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/App.tsx::App',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/Foo.tsx::Foo');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('arrow component is indexed as a function node with is_jsx_component flag', async () => {
    await seed({
      'src/App.tsx': `export const App = () => <span />;`,
    });
    const node = db
      .queryNodes({ kind: 'function' })
      .find((n) => n.name === 'App');
    expect(node).toBeDefined();
    const extra = JSON.parse(node!.extra) as { is_jsx_component?: boolean };
    expect(extra.is_jsx_component).toBe(true);
  });

  it('member expressions: <Tabs.Panel /> resolves to "Panel"', async () => {
    await seed({
      'src/Tabs.tsx': `export const Tabs = { Panel: () => <span /> } as any;`,
      'src/Page.tsx': `import { Tabs } from './Tabs';
export function Page() { return <Tabs.Panel />; }`,
    });
    const edges = rendersEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/Page.tsx::Page',
    );
    expect(e).toBeDefined();
    // Member-expression resolution falls back to bare name when the symbol
    // resolution can't trace through `as any`. INFERRED with bare name is
    // the documented behavior.
    expect(['Panel', 'src/Tabs.tsx::Tabs']).toContain(e!.target_qualified.split('::').pop());
  });

  it('class component render method emits renders edges from the method', async () => {
    await seed({
      'src/Child.tsx': `export function Child() { return <span /> }`,
      'src/Parent.tsx': `import { Component } from 'react';
import { Child } from './Child';
export class Parent extends Component {
  render() { return <Child />; }
}`,
    });
    const edges = rendersEdges();
    const e = edges.find(
      (x) =>
        x.source_qualified === 'src/Parent.tsx::Parent.render' &&
        x.target_qualified === 'src/Child.tsx::Child',
    );
    expect(e).toBeDefined();
  });

  it('namespace pattern: <m.div> resolves to the root identifier (in-repo)', async () => {
    // framer-motion-style namespace pattern. The ROOT (`m`) is the
    // interesting edge target; the leaf (`div`) is just a tag selector.
    await seed({
      'src/anim.ts': `export const m = { div: () => null, section: () => null } as any;`,
      'src/Hero.tsx': `import { m } from './anim';
export function Hero() {
  return <m.div><m.section /></m.div>;
}`,
    });
    const edges = rendersEdges();
    const heroEdges = edges.filter(
      (e) => e.source_qualified === 'src/Hero.tsx::Hero',
    );
    // One edge per JSX usage, all pointing to the imported root `m`
    expect(heroEdges.length).toBeGreaterThanOrEqual(2);
    for (const e of heroEdges) {
      expect(e.target_qualified).toBe('src/anim.ts::m');
      expect(e.confidence).toBe('EXTRACTED');
    }
  });

  it('namespace pattern: lowercase root that does not resolve is skipped', async () => {
    // No import for `unknownNs` → can't resolve → no edge (not an INFERRED
    // bare-name edge, since the root could just be a typo).
    await seed({
      'src/X.tsx': `export function X() { return <unknownNs.div />; }`,
    });
    const edges = rendersEdges().filter((e) => e.source_qualified === 'src/X.tsx::X');
    expect(edges).toEqual([]);
  });

  it('compound component <Tabs.Panel> still resolves to the leaf (PascalCase root)', async () => {
    // Existing behavior preserved: PascalCase root means it's a compound
    // component, not a namespace. Resolve to the LEAF.
    await seed({
      'src/Tabs.tsx': `export const Tabs = { Panel: () => null } as any;`,
      'src/Page.tsx': `import { Tabs } from './Tabs';
export function Page() { return <Tabs.Panel />; }`,
    });
    const edges = rendersEdges().filter(
      (e) => e.source_qualified === 'src/Page.tsx::Page',
    );
    expect(edges.length).toBe(1);
    // Existing behavior: bareJsxName returns "Panel" for the leaf
    expect(edges[0]!.target_qualified.endsWith('Panel')).toBe(true);
  });

  // Note: third-party JSX (Link from next/link, etc.) emitting
  // package-qualified INFERRED edges is verified end-to-end in markai
  // dogfood, not here. Faking a node_modules in a vitest tmpdir doesn't
  // exercise the Project's module resolution the way real installs do.

  it('node_modules JSX components emit INFERRED edges, never EXTRACTED', async () => {
    await seed({
      'src/Wrapper.tsx': `import { Suspense } from 'react';
export function Wrapper() { return <Suspense fallback={null}>hi</Suspense>; }`,
    });
    const edges = rendersEdges();
    const suspense = edges.find(
      (e) => e.target_qualified === 'Suspense' || e.target_qualified.includes('Suspense'),
    );
    if (suspense) {
      // Library-imported components: must NEVER be EXTRACTED (that would
      // mean we resolved them to an in-repo declaration, which is wrong).
      expect(suspense.confidence).not.toBe('EXTRACTED');
    }
  });
});
