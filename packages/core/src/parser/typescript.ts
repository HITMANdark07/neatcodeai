import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  Node,
  Project,
  ScriptTarget,
  type ArrowFunction,
  type CallExpression,
  type ClassDeclaration,
  type Decorator,
  type FunctionDeclaration,
  type FunctionExpression,
  type MethodDeclaration,
  type Symbol as TsSymbol,
} from 'ts-morph';
import type {
  AnnotationArgs,
  BatchInput,
  BatchOutput,
  LanguageAdapter,
  ParsedFile,
} from './language-adapter.js';
import type {
  Confidence,
  EdgeInsert,
  NodeInsert,
  NodeRow,
} from '../schema/types.js';
import { toRelativePosix } from '../util/paths.js';
import {
  discoverTsConfigs,
  tsconfigForFile,
  type DiscoveredTsConfig,
} from '../sync/tsconfig.js';

/**
 * Decorators whose arguments are class symbols and should be tracked as graph
 * edges (e.g. `@UseGuards(MyGuard)` → edge from the decorated node to MyGuard).
 * Without this, the parser would only know that a `@UseGuards` decorator exists
 * — not which guard class it references — so any "what guards run on X" query
 * would return false positives via name-similarity ranking.
 */
const SYMBOL_ARG_DECORATORS = new Set([
  'UseGuards',
  'UseInterceptors',
  'UsePipes',
  'UseFilters',
]);

/**
 * Extract `provides` + `imports_module` edges from a class's `@Module(...)`
 * decorator. The decorator argument is an object literal with arrays of
 * class references:
 *
 *   @Module({
 *     imports: [SequelizeModule.forFeature([...]), IntegrationsServicesModule],
 *     providers: [AdsAuditService, AdAccountSnapshotService],
 *     controllers: [AdsAuditController],
 *     exports: [AdsAuditService],
 *   })
 *
 * Mappings:
 *   - `providers: [X, Y]`   → emit `provides` edges to X and Y
 *   - `controllers: [X]`    → emit `provides` edges (controllers ARE providers
 *                             in NestJS DI, just with a different lifecycle)
 *   - `imports: [M, ...]`   → emit `imports_module` edges. For dynamic-module
 *                             call expressions like `SequelizeModule.forFeature(...)`,
 *                             resolve to the rightmost class identifier
 *                             (`SequelizeModule`).
 *   - `exports: [...]`      → skipped for v1; re-exports are derivable from `provides`
 *
 * Targets are resolved via the TypeChecker (batch mode only) so reverse
 * lookups like "which modules provide this service" actually work.
 */
function extractModuleEdges(
  decorators: Decorator[],
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
  batchMode: boolean,
): EdgeInsert[] {
  const moduleDec = decorators.find((d) => d.getName() === 'Module');
  if (!moduleDec) return [];
  const args = moduleDec.getArguments();
  if (args.length === 0) return [];
  const arg0 = args[0];
  if (!arg0 || !Node.isObjectLiteralExpression(arg0)) return [];

  const out: EdgeInsert[] = [];
  for (const prop of arg0.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;
    const key = prop.getName();
    const initializer = prop.getInitializer();
    if (!initializer || !Node.isArrayLiteralExpression(initializer)) continue;

    let edgeKind: 'provides' | 'imports_module' | 'exports' | null = null;
    if (key === 'providers' || key === 'controllers') edgeKind = 'provides';
    else if (key === 'imports') edgeKind = 'imports_module';
    else if (key === 'exports') edgeKind = 'exports';
    else continue;

    for (const element of initializer.getElements()) {
      const edge = resolveModuleArrayElement(
        element,
        edgeKind,
        sourceQualified,
        filePath,
        repoRoot,
        batchMode,
      );
      if (edge) out.push(edge);
    }
  }
  return out;
}

/**
 * Resolve a single element of providers/imports/controllers array.
 * Identifier → class reference. CallExpression (dynamic module like
 * `SequelizeModule.forFeature(...)`) → rightmost class identifier of the
 * callee. Anything else → emit INFERRED with the element's text.
 */
function resolveModuleArrayElement(
  element: import('ts-morph').Expression,
  edgeKind: 'provides' | 'imports_module' | 'exports',
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
  batchMode: boolean,
): EdgeInsert | null {
  // Dynamic module: SomeModule.forRoot(...) → take SomeModule (the receiver)
  let target: import('ts-morph').Node = element;
  if (Node.isCallExpression(element)) {
    const callee = element.getExpression();
    if (Node.isPropertyAccessExpression(callee)) {
      target = callee.getExpression();
    } else if (Node.isIdentifier(callee)) {
      target = callee;
    }
  }

  const bare = target.getText().trim();
  if (!bare) return null;

  // Resolve the symbol via TypeChecker when we're in batch mode.
  let resolved: string | 'EXTERNAL' | null = null;
  let symbol: TsSymbol | undefined;
  if (batchMode && Node.isExpression(target)) {
    symbol = target.getSymbol();
    resolved = resolveSymbolToQualifiedName(symbol, repoRoot);
  }

  // For module imports, dynamic factories like SequelizeModule.forFeature(...)
  // and BullModule.registerQueue(...) point to classes in node_modules.
  // We DO want these visible — agents asking "what does this module import?"
  // should see "@nestjs/sequelize::SequelizeModule", not nothing. Apply the
  // same package-qualified pattern we use for third-party JSX.
  if (resolved === 'EXTERNAL') {
    if (edgeKind === 'imports_module') {
      const pkg = packageNameFromSymbol(symbol);
      const targetQualified = pkg ? `${pkg}::${bare}` : bare;
      return {
        kind: edgeKind,
        source_qualified: sourceQualified,
        target_qualified: targetQualified,
        file_path: filePath,
        line: element.getStartLineNumber(),
        confidence: 'INFERRED',
      };
    }
    // For provides/exports, an external target is unusual (you can't provide
    // a class you don't own). Drop these — they're noise.
    return null;
  }

  const targetQualified = resolved ?? bare;
  const confidence: Confidence = resolved ? 'EXTRACTED' : 'INFERRED';

  return {
    kind: edgeKind,
    source_qualified: sourceQualified,
    target_qualified: targetQualified,
    file_path: filePath,
    line: element.getStartLineNumber(),
    confidence,
  };
}

/**
 * For each decorator applied to a class/method, resolve the decorator
 * NAME to its function declaration. When the declaration lives in the
 * repo (not node_modules), emit a `decorated-by` edge from the decorated
 * entity → the factory function. This makes reverse traversal work:
 *
 *   `query_graph relation:'decorated-by' direction:'incoming'` on
 *   `auth.decorator.ts::Auth` returns every controller / method using @Auth().
 *
 * Without this, decorator factories appear "dead" in the graph because
 * nothing points back to them. Framework decorators from node_modules
 * (e.g. `@Get`, `@Post`, `@Controller` from @nestjs/common) are filtered
 * out — they remain only on `node.extra.decorators`.
 */
function decoratorFactoryEdges(
  decorators: Decorator[],
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
  batchMode: boolean,
): EdgeInsert[] {
  if (!batchMode) return [];
  const out: EdgeInsert[] = [];
  for (const dec of decorators) {
    // Decorator's expression is either an Identifier (`@Foo`) or a
    // CallExpression (`@Foo(...)`). Either way, walk to the callee/identifier.
    let target: Node = dec.getExpression();
    if (Node.isCallExpression(target)) {
      target = target.getExpression();
    }
    if (!Node.isExpression(target)) continue;
    const symbol = target.getSymbol();
    const resolved = resolveSymbolToQualifiedName(symbol, repoRoot);
    if (!resolved || resolved === 'EXTERNAL') continue; // skip node_modules

    out.push({
      kind: 'decorated-by',
      source_qualified: sourceQualified,
      target_qualified: resolved,
      file_path: filePath,
      line: dec.getStartLineNumber(),
      confidence: 'EXTRACTED',
      extra: { decorator: dec.getName(), kind: 'factory' },
    });
  }
  return out;
}

/**
 * Capture each decorator's argument values for storage on `extra.decorator_args`.
 * Cap each arg at this length to bound DB row size on decorators with very
 * large object literals. Composite-factory args are captured separately
 * via `composes` (no cap there).
 */
const DECORATOR_ARG_CAP = 60;

interface CapturedDecoratorArgs {
  name: string;
  args: string[];
}
function captureDecoratorArgs(decorators: Decorator[]): CapturedDecoratorArgs[] {
  const out: CapturedDecoratorArgs[] = [];
  for (const dec of decorators) {
    const name = dec.getName();
    const argNodes = dec.getArguments();
    const args: string[] = [];
    for (const a of argNodes) {
      let text = a.getText().trim();
      if (text.length > DECORATOR_ARG_CAP) {
        text = text.slice(0, DECORATOR_ARG_CAP) + '…';
      }
      args.push(text);
    }
    out.push({ name, args });
  }
  return out;
}

function decoratorArgEdges(
  decorators: Decorator[],
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
  batchMode: boolean,
): EdgeInsert[] {
  const out: EdgeInsert[] = [];
  for (const dec of decorators) {
    const name = dec.getName();
    if (!SYMBOL_ARG_DECORATORS.has(name)) continue;
    for (const arg of dec.getArguments()) {
      const text = arg.getText().trim();
      if (!text) continue;
      // Resolve the class symbol to its declaration's qualified_name so
      // reverse traversal ("who uses @PermissionsGuard?") works. Without
      // this, the edge target is just the bare class name and reverse
      // lookups silently return zero.
      let resolved: string | 'EXTERNAL' | null = null;
      if (batchMode && Node.isExpression(arg)) {
        const symbol = arg.getSymbol();
        resolved = resolveSymbolToQualifiedName(symbol, repoRoot);
        if (resolved === 'EXTERNAL') continue;
      }
      const targetQualified = resolved ?? text;
      const confidence: Confidence = resolved ? 'EXTRACTED' : 'INFERRED';
      out.push({
        kind: 'decorated-by',
        source_qualified: sourceQualified,
        target_qualified: targetQualified,
        file_path: filePath,
        line: dec.getStartLineNumber(),
        confidence,
        extra: { decorator: name },
      });
    }
  }
  return out;
}

export interface TypeScriptAdapterOptions {
  /**
   * Optional shared Project. When provided, the adapter assumes source files
   * are pre-loaded and runs cross-file symbol resolution (call edges include
   * fully qualified targets). When omitted, the adapter creates an isolated
   * in-memory Project — used by `validate_diff` for fast per-file parsing
   * without cross-file lookups.
   */
  project?: Project;
}

export class TypeScriptAdapter implements LanguageAdapter {
  private readonly project: Project;
  /** True when this adapter shares an externally-owned Project (batch mode). */
  private readonly batchMode: boolean;

  constructor(opts: TypeScriptAdapterOptions = {}) {
    if (opts.project) {
      this.project = opts.project;
      this.batchMode = true;
    } else {
      this.project = new Project({
        useInMemoryFileSystem: true,
        skipFileDependencyResolution: true,
        compilerOptions: {
          target: ScriptTarget.ES2022,
          allowJs: false,
          experimentalDecorators: true,
        },
      });
      this.batchMode = false;
    }
  }

  matches(filePath: string): boolean {
    return /\.tsx?$/.test(filePath) && !/\.d\.ts$/.test(filePath);
  }

  parse(filePath: string, source: string, repoRoot: string): ParsedFile {
    const relPath = toRelativePosix(filePath, repoRoot);

    // In batch mode the file is already loaded into the shared Project; we
    // look it up so symbol resolution sees the same instance the rest of
    // the project sees. In isolated mode we create+remove around the parse.
    let sourceFile = this.batchMode ? this.project.getSourceFile(filePath) : null;
    let createdHere = false;
    if (!sourceFile) {
      sourceFile = this.project.createSourceFile(filePath, source, {
        overwrite: true,
      });
      createdHere = true;
    }

    const nodes: NodeInsert[] = [];
    const edges: EdgeInsert[] = [];

    nodes.push({
      kind: 'file',
      name: basename(relPath),
      qualified_name: relPath,
      file_path: relPath,
      line_start: 1,
      line_end: sourceFile.getEndLineNumber(),
      confidence: 'EXTRACTED',
    });

    for (const imp of sourceFile.getImportDeclarations()) {
      const specifier = imp.getModuleSpecifierValue();
      // Try to resolve the import to its actual source file via ts-morph.
      // When resolved AND the target is in the repo, use the repo-relative
      // path so reverse lookups ("which files import this file?") work.
      // node_modules + unresolvable specifiers fall back to INFERRED with
      // the bare specifier so the edge data is still preserved.
      let targetQualified = specifier;
      let confidence: Confidence = 'INFERRED';
      if (this.batchMode) {
        const targetFile = imp.getModuleSpecifierSourceFile();
        if (targetFile) {
          const targetPath = targetFile.getFilePath();
          if (
            !targetPath.includes('/node_modules/') &&
            targetPath.startsWith(repoRoot)
          ) {
            targetQualified = toRelativePosix(targetPath, repoRoot);
            confidence = 'EXTRACTED';
          }
        }
      }
      edges.push({
        kind: 'imports',
        source_qualified: relPath,
        target_qualified: targetQualified,
        file_path: relPath,
        line: imp.getStartLineNumber(),
        confidence,
      });
    }

    for (const cls of sourceFile.getClasses()) {
      const className = cls.getName();
      if (!className) continue;

      const classQualified = `${relPath}::${className}`;
      const classDecorators = cls.getDecorators();
      const decoratorNames = classDecorators.map((d) => d.getName());
      const isNestModule = decoratorNames.includes('Module');
      const isNestController = decoratorNames.includes('Controller');
      const isNestInjectable = decoratorNames.includes('Injectable');

      edges.push(...decoratorArgEdges(classDecorators, classQualified, relPath, repoRoot, this.batchMode));
      edges.push(...decoratorFactoryEdges(classDecorators, classQualified, relPath, repoRoot, this.batchMode));

      const classDecoratorArgs = captureDecoratorArgs(classDecorators);
      nodes.push({
        kind: isNestModule ? 'nest_module' : 'class',
        name: className,
        qualified_name: classQualified,
        file_path: relPath,
        line_start: cls.getStartLineNumber(),
        line_end: cls.getEndLineNumber(),
        extra: {
          decorators: decoratorNames,
          decorator_args: classDecoratorArgs,
          isController: isNestController,
          isInjectable: isNestInjectable,
        },
        confidence: 'EXTRACTED',
      });

      edges.push({
        kind: 'contains',
        source_qualified: relPath,
        target_qualified: classQualified,
        file_path: relPath,
        line: cls.getStartLineNumber(),
        confidence: 'EXTRACTED',
      });

      // NestJS @Module(...) — emit provides + imports_module edges from
      // the decorator argument's `providers`, `controllers`, and `imports`
      // arrays. Without this, the schema's `provides`/`imports_module`
      // edge kinds exist but no parser ever emits them, and "which module
      // owns this service" returns nothing.
      if (isNestModule) {
        edges.push(
          ...extractModuleEdges(
            classDecorators,
            classQualified,
            relPath,
            repoRoot,
            this.batchMode,
          ),
        );
      }

      const ext = cls.getExtends();
      if (ext) {
        const extExpr = ext.getExpression();
        const bare = extExpr.getText();
        let resolved: string | 'EXTERNAL' | null = null;
        if (this.batchMode) {
          // Class can extend a call expression (e.g. `extends createZodDto(...)`);
          // for those, resolve the call's expression (i.e. the rightmost callee).
          // Otherwise resolve the expression directly.
          const target = Node.isCallExpression(extExpr)
            ? extExpr.getExpression()
            : extExpr;
          resolved = resolveSymbolToQualifiedName(target.getSymbol(), repoRoot);
          if (resolved === 'EXTERNAL') resolved = null; // keep the edge, mark INFERRED
        }
        edges.push({
          kind: 'extends',
          source_qualified: classQualified,
          target_qualified: resolved ?? bare,
          file_path: relPath,
          line: ext.getStartLineNumber(),
          confidence: resolved ? 'EXTRACTED' : 'INFERRED',
        });
      }

      for (const impl of cls.getImplements()) {
        const implExpr = impl.getExpression();
        const bare = implExpr.getText();
        let resolved: string | 'EXTERNAL' | null = null;
        if (this.batchMode) {
          resolved = resolveSymbolToQualifiedName(implExpr.getSymbol(), repoRoot);
          if (resolved === 'EXTERNAL') resolved = null;
        }
        edges.push({
          kind: 'implements',
          source_qualified: classQualified,
          target_qualified: resolved ?? bare,
          file_path: relPath,
          line: impl.getStartLineNumber(),
          confidence: resolved ? 'EXTRACTED' : 'INFERRED',
        });
      }

      for (const method of cls.getMethods()) {
        const methodName = method.getName();
        const methodQualified = `${classQualified}.${methodName}`;
        const methodDecorators = method.getDecorators();
        nodes.push({
          kind: 'method',
          name: methodName,
          qualified_name: methodQualified,
          file_path: relPath,
          line_start: method.getStartLineNumber(),
          line_end: method.getEndLineNumber(),
          parent_qualified: classQualified,
          extra: {
            decorators: methodDecorators.map((d) => d.getName()),
            decorator_args: captureDecoratorArgs(methodDecorators),
            params: method.getParameters().map((p) => p.getText()),
            returnType: method.getReturnTypeNode()?.getText(),
          },
          confidence: 'EXTRACTED',
        });
        edges.push({
          kind: 'contains',
          source_qualified: classQualified,
          target_qualified: methodQualified,
          file_path: relPath,
          line: method.getStartLineNumber(),
          confidence: 'EXTRACTED',
        });
        edges.push(
          ...decoratorArgEdges(methodDecorators, methodQualified, relPath, repoRoot, this.batchMode),
          ...decoratorFactoryEdges(methodDecorators, methodQualified, relPath, repoRoot, this.batchMode),
        );

        // Walk the method body for call expressions. Resolved targets land
        // as `calls` edges with confidence reflecting how well we resolved.
        if (this.batchMode) {
          for (const callEdge of extractCallEdges(
            method,
            methodQualified,
            relPath,
            repoRoot,
          )) {
            edges.push(callEdge);
          }
          for (const jsxEdge of extractJsxEdges(
            method,
            methodQualified,
            relPath,
            repoRoot,
          )) {
            edges.push(jsxEdge);
          }
        }
      }

      const ctor = cls.getConstructors()[0];
      if (ctor) {
        for (const param of ctor.getParameters()) {
          const typeNode = param.getTypeNode();
          if (!typeNode) continue;
          const typeText = typeNode.getText();
          if (!typeText) continue;

          // Resolve the parameter type to its declaration's qualified_name
          // via the TypeChecker so reverse traversal ("who injects this?")
          // works. Falls back to bare-name INFERRED when the type can't be
          // resolved — common in isolated mode where the project Project
          // doesn't have full type info.
          let resolved: string | 'EXTERNAL' | null = null;
          if (this.batchMode) {
            const sym = typeNode.getType().getSymbol() ?? typeNode.getSymbol();
            resolved = resolveSymbolToQualifiedName(sym, repoRoot);
          }
          if (resolved === 'EXTERNAL') continue;
          const targetQualified = resolved ?? typeText;
          const confidence: Confidence = resolved ? 'EXTRACTED' : 'INFERRED';

          edges.push({
            kind: 'injects',
            source_qualified: classQualified,
            target_qualified: targetQualified,
            file_path: relPath,
            line: param.getStartLineNumber(),
            confidence,
          });
        }
      }
    }

    // Interfaces are nodes so `implements` / `extends` edges land on something
    // findable (`find_node Router`), not a dangling qualified name.
    for (const iface of sourceFile.getInterfaces()) {
      const ifaceName = iface.getName();
      const ifaceQualified = `${relPath}::${ifaceName}`;
      nodes.push({
        kind: 'interface',
        name: ifaceName,
        qualified_name: ifaceQualified,
        file_path: relPath,
        line_start: iface.getStartLineNumber(),
        line_end: iface.getEndLineNumber(),
        extra: {},
        confidence: 'EXTRACTED',
      });
      edges.push({
        kind: 'contains',
        source_qualified: relPath,
        target_qualified: ifaceQualified,
        file_path: relPath,
        line: iface.getStartLineNumber(),
        confidence: 'EXTRACTED',
      });
      for (const ext of iface.getExtends()) {
        const extExpr = ext.getExpression();
        let resolved: string | 'EXTERNAL' | null = null;
        if (this.batchMode) {
          resolved = resolveSymbolToQualifiedName(extExpr.getSymbol(), repoRoot);
          if (resolved === 'EXTERNAL') resolved = null;
        }
        edges.push({
          kind: 'extends',
          source_qualified: ifaceQualified,
          target_qualified: resolved ?? extExpr.getText(),
          file_path: relPath,
          line: ext.getStartLineNumber(),
          confidence: resolved ? 'EXTRACTED' : 'INFERRED',
        });
      }
    }

    for (const fn of sourceFile.getFunctions()) {
      const fnName = fn.getName();
      if (!fnName) continue;
      const fnQualified = `${relPath}::${fnName}`;
      const composition = detectFactoryCompositions(fn);
      const extra: Record<string, unknown> = {
        params: fn.getParameters().map((p) => p.getText()),
        returnType: fn.getReturnTypeNode()?.getText(),
      };
      if (composition) {
        extra.is_decorator_factory = true;
        extra.composes = composition.entries;
        if (composition.partial) extra.composes_partial = true;
      }
      nodes.push({
        kind: 'function',
        name: fnName,
        qualified_name: fnQualified,
        file_path: relPath,
        line_start: fn.getStartLineNumber(),
        line_end: fn.getEndLineNumber(),
        extra,
        confidence: 'EXTRACTED',
      });
      edges.push({
        kind: 'contains',
        source_qualified: relPath,
        target_qualified: fnQualified,
        file_path: relPath,
        line: fn.getStartLineNumber(),
        confidence: 'EXTRACTED',
      });

      if (this.batchMode) {
        for (const callEdge of extractCallEdges(
          fn,
          fnQualified,
          relPath,
          repoRoot,
        )) {
          edges.push(callEdge);
        }
        for (const jsxEdge of extractJsxEdges(
          fn,
          fnQualified,
          relPath,
          repoRoot,
        )) {
          edges.push(jsxEdge);
        }
      }
    }

    // Top-level functions written as `const name = (...) => ...` or
    // `const name = function (...) {...}` don't appear in getFunctions(). They
    // are plain functions (Hono's `compose`, utility modules), React
    // components (`export const App = () => <Foo />`) and decorator factories
    // (`export const Foo = (...) => applyDecorators(...)`). Index each as a
    // function node, flag the component / factory shapes, and walk the body
    // for calls (and JSX). Only module-level declarations: arrow functions
    // nested inside other functions stay part of their enclosing function.
    for (const varDecl of sourceFile.getVariableDeclarations()) {
      const varName = varDecl.getName();
      if (!varName) continue;
      const init = varDecl.getInitializer();
      if (!init) continue;
      if (!Node.isArrowFunction(init) && !Node.isFunctionExpression(init)) continue;
      const fnQualified = `${relPath}::${varName}`;
      // Don't double-emit if a function declaration already exists with the same name.
      if (nodes.some((n) => n.qualified_name === fnQualified)) continue;
      const hasJsx = arrowBodyHasJsx(init);
      const composition = detectFactoryCompositions(init);
      const extra: Record<string, unknown> = {
        params: init.getParameters().map((p) => p.getText()),
      };
      if (hasJsx) extra.is_jsx_component = true;
      if (composition) {
        extra.is_decorator_factory = true;
        extra.composes = composition.entries;
        if (composition.partial) extra.composes_partial = true;
      }
      nodes.push({
        kind: 'function',
        name: varName,
        qualified_name: fnQualified,
        file_path: relPath,
        line_start: varDecl.getStartLineNumber(),
        line_end: varDecl.getEndLineNumber(),
        extra,
        confidence: 'EXTRACTED',
      });
      edges.push({
        kind: 'contains',
        source_qualified: relPath,
        target_qualified: fnQualified,
        file_path: relPath,
        line: varDecl.getStartLineNumber(),
        confidence: 'EXTRACTED',
      });
      // Walk the body for calls (e.g. a factory that composes other factories,
      // or `every` calling `compose`); without this the callees look dead.
      if (this.batchMode) {
        for (const callEdge of extractCallEdges(
          init,
          fnQualified,
          relPath,
          repoRoot,
        )) {
          edges.push(callEdge);
        }
        if (hasJsx) {
          for (const jsxEdge of extractJsxEdges(
            init,
            fnQualified,
            relPath,
            repoRoot,
          )) {
            edges.push(jsxEdge);
          }
        }
      }
    }

    if (createdHere && !this.batchMode) {
      this.project.removeSourceFile(sourceFile);
    }
    return { nodes, edges };
  }

  /**
   * Batch-mode parsing for indexRepo. Sets up multi-tsconfig ts-morph
   * Project routing internally, then parses each file against the right
   * Project so cross-file symbol resolution is accurate.
   *
   * Strategy:
   *   - Discover every tsconfig.json in the repo (depth ≤ 3, skip node_modules).
   *   - Per file, route to the Project owned by the deepest containing tsconfig.
   *   - Files not under any tsconfig fall through to a default disk-backed
   *     Project so JS/TS-without-tsconfig still works.
   *   - Each Project lazily created on first use; bounded via
   *     skipAddingFilesFromTsConfig:true so memory doesn't blow up on large
   *     monorepos.
   *
   * indexRepo doesn't need to know any of this — it just calls parseBatch
   * and gets back a Map of results.
   */
  parseBatch(repoRoot: string, files: BatchInput[]): BatchOutput {
    const out: BatchOutput = new Map();

    const discovered = discoverTsConfigs(repoRoot);
    const rootTsConfig = join(repoRoot, 'tsconfig.json');
    if (
      existsSync(rootTsConfig) &&
      !discovered.find((c) => c.path === rootTsConfig)
    ) {
      discovered.push({ path: rootTsConfig, dir: repoRoot });
    }
    discovered.sort((a, b) => b.dir.length - a.dir.length);

    const projects = new Map<string, Project>(); // tsconfig path → Project
    let fallbackProject: Project | null = null;
    const adapters = new Map<Project, TypeScriptAdapter>();

    function getProjectForCfg(cfg: DiscoveredTsConfig | null): Project {
      if (cfg) {
        let p = projects.get(cfg.path);
        if (!p) {
          p = new Project({
            tsConfigFilePath: cfg.path,
            skipAddingFilesFromTsConfig: true,
          });
          projects.set(cfg.path, p);
        }
        return p;
      }
      if (!fallbackProject) {
        fallbackProject = new Project({
          skipFileDependencyResolution: false,
          compilerOptions: {
            target: ScriptTarget.ES2022,
            allowJs: false,
            experimentalDecorators: true,
          },
        });
      }
      return fallbackProject;
    }

    function getAdapterFor(project: Project): TypeScriptAdapter {
      let a = adapters.get(project);
      if (!a) {
        a = new TypeScriptAdapter({ project });
        adapters.set(project, a);
      }
      return a;
    }

    // Phase 1: load all source contents into their assigned Projects so
    // cross-file symbol resolution sees a complete picture.
    const fileToProject = new Map<string, Project>();
    for (const f of files) {
      const cfg = tsconfigForFile(f.path, discovered);
      const project = getProjectForCfg(cfg);
      try {
        project.createSourceFile(f.path, f.source, { overwrite: true });
      } catch {
        // Best-effort; downstream parse will surface a real error.
      }
      fileToProject.set(f.path, project);
    }

    // Phase 2: parse with the per-Project adapter so the TypeChecker has
    // every file already loaded. Failed files are simply absent from the
    // output map — the caller treats absence as failure.
    for (const f of files) {
      const project = fileToProject.get(f.path);
      if (!project) continue;
      const adapter = getAdapterFor(project);
      try {
        const parsed = adapter.parse(f.path, f.source, repoRoot);
        out.set(f.path, parsed);
      } catch {
        // Skip this file; indexRepo treats missing entries as failures.
      }
    }

    return out;
  }

  /**
   * v0.1.1 LOCK 3 — language-neutral rule engine helper.
   *
   * Returns the decorator names attached to this node. Reads
   * `extra.decorators` defensively — malformed JSON or unexpected shape
   * yields `[]`, never throws.
   */
  getAnnotations(node: NodeRow): string[] {
    let raw: unknown;
    try {
      raw = JSON.parse(node.extra);
    } catch {
      return [];
    }
    if (!raw || typeof raw !== 'object') return [];
    const decorators = (raw as { decorators?: unknown }).decorators;
    if (!Array.isArray(decorators)) return [];
    return decorators.filter((d): d is string => typeof d === 'string');
  }

  /**
   * v0.1.1 LOCK 3 — language-neutral rule engine helper.
   *
   * Returns the captured argument values per decorator. Maps to TypeScript's
   * `extra.decorator_args` shape — an array of `{ name, args[] }` entries
   * where each `args[i]` is the source text of one argument (capped at
   * ~60 chars at parse time).
   *
   * Defensive parse: any malformed entry is silently dropped. The whole
   * call returns `[]` on JSON parse failure or on missing/non-array
   * `decorator_args`.
   */
  getAnnotationArgs(node: NodeRow): AnnotationArgs[] {
    let raw: unknown;
    try {
      raw = JSON.parse(node.extra);
    } catch {
      return [];
    }
    if (!raw || typeof raw !== 'object') return [];
    const list = (raw as { decorator_args?: unknown }).decorator_args;
    if (!Array.isArray(list)) return [];
    const out: AnnotationArgs[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const name = (entry as { name?: unknown }).name;
      const args = (entry as { args?: unknown }).args;
      if (typeof name !== 'string') continue;
      if (!Array.isArray(args)) continue;
      const stringArgs = args.filter((a): a is string => typeof a === 'string');
      // Drop the entry only if every arg was non-string AND the original
      // had entries — otherwise allow legitimate `args: []`.
      if (args.length > 0 && stringArgs.length === 0) continue;
      out.push({ name, args: stringArgs });
    }
    return out;
  }

  /**
   * v0.1.1 LOCK 1 — parse virtual file content (typically the post-edit
   * content from `validate_diff`) without touching disk.
   *
   * Implementation notes:
   *   - We use the adapter's existing `Project` (in-memory or batch-mode)
   *     so the same extraction code paths apply. In batch mode the file
   *     is already in the Project; we overwrite it with the virtual
   *     content for the parse, then restore disk content after via
   *     `refreshFromFileSystem()`.
   *   - In isolated mode (no shared Project) the in-memory file system
   *     is fresh — we add the file with `overwrite: true`, parse, then
   *     remove. Subsequent calls see a clean Project.
   *   - Throws if `virtualPath` doesn't match — callers are routing
   *     through the wrong adapter.
   */
  parseSource(
    content: string,
    virtualPath: string,
  ): { nodes: NodeInsert[]; edges: EdgeInsert[]; failed?: boolean } {
    if (!this.matches(virtualPath)) {
      throw new Error(
        `TypeScriptAdapter.parseSource called with non-TS path: ${virtualPath}. ` +
          `Route to the matching adapter via adapterFor(node) instead.`,
      );
    }

    // Inject virtual content. In batch mode the file may already exist
    // in the Project (loaded from disk during indexing) — overwrite it,
    // parse, then refresh from disk so subsequent batch operations see
    // truth. In isolated mode the in-memory FS is fresh; we'll remove
    // the file after parse to avoid leaking into later calls.
    const existed = !!this.project.getSourceFile(virtualPath);
    let sourceFile;
    try {
      sourceFile = this.project.createSourceFile(virtualPath, content, {
        overwrite: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `TypeScriptAdapter.parseSource: failed to inject virtual content for ${virtualPath}: ${msg}`,
      );
    }

    let parsed: ParsedFile;
    try {
      // Synthetic repoRoot — when batchMode is false the parser doesn't
      // do cross-file symbol resolution so the value barely matters; we
      // pass the virtualPath's parent to keep relative paths sensible.
      // Callers that need cross-file resolution should use parseBatch.
      const repoRoot = inferRepoRootFromPath(virtualPath);
      parsed = this.parse(virtualPath, content, repoRoot);
    } catch (err) {
      // Cleanup before re-throwing.
      this.cleanupAfterParseSource(virtualPath, existed);
      const msg = err instanceof Error ? err.message : String(err);
      // Returning failed is more useful for validate_diff callers than
      // raising — the agent can keep going on other files. For a hard
      // bug (truly unparseable) the consumer can interpret `failed`.
      void sourceFile;
      void msg;
      return { nodes: [], edges: [], failed: true };
    }

    this.cleanupAfterParseSource(virtualPath, existed);
    return parsed;
  }

  /**
   * Cleanup the virtual injection from `parseSource`. If the file existed
   * on disk before, refresh it from the filesystem so later batch passes
   * see truth. If it was synthesized for the parse, remove it entirely.
   *
   * Kept as a method (not inline) so the cleanup happens identically on
   * the success and error paths.
   */
  private cleanupAfterParseSource(
    virtualPath: string,
    existedBefore: boolean,
  ): void {
    const sf = this.project.getSourceFile(virtualPath);
    if (!sf) return;
    if (existedBefore) {
      // The Project knew about this file before — likely loaded from disk.
      // Refresh from disk so future operations see truth, not virtual.
      // refreshFromFileSystemSync exists on ts-morph SourceFile.
      try {
        sf.refreshFromFileSystemSync();
      } catch {
        // If the disk file is gone, fall back to removing the virtual.
        this.project.removeSourceFile(sf);
      }
      return;
    }
    // Synthesized just for this parse — remove cleanly.
    this.project.removeSourceFile(sf);
  }
}

/**
 * Best-effort repoRoot inference for `parseSource` — used when the caller
 * just hands us a relative virtual path. The parser uses repoRoot only for
 * trimming absolute paths into repo-relative ones, so for relative paths
 * we return the empty string and toRelativePosix is a no-op. For absolute
 * paths we walk up to the file's parent — accurate enough for isolated
 * parses where cross-file resolution doesn't fire.
 */
function inferRepoRootFromPath(path: string): string {
  // Absolute Unix path — repoRoot guess is the path's first segment up
  // to a known boundary. Best-effort only; isolated mode doesn't need an
  // accurate repoRoot.
  if (path.startsWith('/')) {
    const parts = path.split('/');
    // Walk back until we have at least a 1-segment "repo" boundary. For
    // a synthetic /tmp/foo/src/bar.ts, returning /tmp/foo gives a sane
    // relPath. Lacking any signal, pick the path's directory.
    return parts.slice(0, Math.max(parts.length - 1, 1)).join('/') || '/';
  }
  // Relative path — repoRoot empty string keeps toRelativePosix sane.
  return '';
}

/**
 * A composite decorator factory is a function whose body returns the result
 * of `applyDecorators(...)`. We surface each call expression passed to
 * applyDecorators as a `{kind, args}` entry — these are the decorators the
 * factory inlines when applied. Returns null if the function isn't a
 * recognized factory shape.
 *
 * Recognized shapes:
 *   function Auth() { return applyDecorators(UseGuards(JwtGuard), ApiTags('x')); }
 *   () => applyDecorators(UseGuards(JwtGuard))
 *   () => { return applyDecorators(...); }
 */
interface ComposedEntry {
  kind: string;
  args: string[];
}
interface FactoryComposition {
  entries: ComposedEntry[];
  /**
   * True when at least one applyDecorators arg couldn't be statically
   * captured — typically a conditional spread like
   * `...(roles.length ? [Roles(...roles)] : [])`. Agents reading composes
   * should treat the entries list as a lower bound, not an exhaustive
   * inventory.
   */
  partial: boolean;
}
function detectFactoryCompositions(
  fn: FunctionDeclaration | ArrowFunction | FunctionExpression,
): FactoryComposition | null {
  const apply = findApplyDecoratorsCall(fn);
  if (!apply) return null;
  const out: ComposedEntry[] = [];
  let partial = false;
  for (const arg of apply.getArguments()) {
    if (Node.isSpreadElement(arg)) {
      partial = true;
      continue;
    }
    if (!Node.isCallExpression(arg)) continue;
    const expr = arg.getExpression();
    let kind: string | null = null;
    if (Node.isIdentifier(expr)) kind = expr.getText();
    else if (Node.isPropertyAccessExpression(expr)) kind = expr.getName();
    if (!kind) continue;
    const args: string[] = [];
    for (const a of arg.getArguments()) {
      if (Node.isIdentifier(a) || Node.isPropertyAccessExpression(a)) {
        args.push(a.getText());
      } else if (Node.isStringLiteral(a) || Node.isNoSubstitutionTemplateLiteral(a)) {
        args.push(a.getLiteralText());
      } else {
        // Complex arg (object literal, expression). Capture FULL text —
        // truncating mid-string corrupts data and misleads the agent.
        args.push(a.getText());
      }
    }
    out.push({ kind, args });
  }
  if (out.length === 0 && !partial) return null;
  return { entries: out, partial };
}

function findApplyDecoratorsCall(
  fn: FunctionDeclaration | ArrowFunction | FunctionExpression,
): CallExpression | null {
  // Arrow with concise body: () => applyDecorators(...)
  if (Node.isArrowFunction(fn)) {
    const body = fn.getBody();
    if (Node.isCallExpression(body)) {
      return isApplyDecorators(body) ? body : null;
    }
  }
  // Block body — find the (last) `return applyDecorators(...)` statement
  const block = Node.isFunctionDeclaration(fn) || Node.isFunctionExpression(fn) || Node.isArrowFunction(fn) ? fn.getBody() : undefined;
  if (!block || !Node.isBlock(block)) return null;
  for (const stmt of block.getStatements()) {
    if (!Node.isReturnStatement(stmt)) continue;
    const expr = stmt.getExpression();
    if (expr && Node.isCallExpression(expr) && isApplyDecorators(expr)) return expr;
  }
  return null;
}

function isApplyDecorators(call: CallExpression): boolean {
  const expr = call.getExpression();
  if (Node.isIdentifier(expr)) return expr.getText() === 'applyDecorators';
  if (Node.isPropertyAccessExpression(expr)) return expr.getName() === 'applyDecorators';
  return false;
}


/**
 * Walk every CallExpression and `new X()` inside the given method/function
 * body. For each one, attempt to resolve the call target to a declaration
 * in the indexed repo and emit a `calls` edge.
 *
 *   - Resolved to a method/function declared in this repo → confidence
 *     EXTRACTED, target is the declaration's full qualified_name.
 *   - Resolved to a declaration in node_modules / TS lib → skip (don't
 *     pollute the graph with `Promise.resolve`, `console.log`, etc.).
 *   - Couldn't resolve (dynamic, `any` receiver, missing types) → confidence
 *     INFERRED, target is the bare name being called.
 */
type CallableBody = MethodDeclaration | FunctionDeclaration | ArrowFunction | FunctionExpression;

function extractCallEdges(
  body: CallableBody,
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
): EdgeInsert[] {
  const out: EdgeInsert[] = [];
  body.forEachDescendant((node) => {
    // Skip CallExpressions that live inside decorator metadata: @Get('/x'),
    // @Query() on params, etc. — those parse as CallExpressions but they
    // are framework-metadata factory calls, not user method-body calls.
    if (isInsideDecorator(node)) return;
    if (Node.isCallExpression(node)) {
      const edge = resolveCallTarget(node, sourceQualified, filePath, repoRoot);
      if (edge) out.push(edge);
    } else if (Node.isNewExpression(node)) {
      const edge = resolveNewTarget(node, sourceQualified, filePath, repoRoot);
      if (edge) out.push(edge);
    }
  });
  return out;
}

/**
 * Walk every JsxElement / JsxSelfClosingElement inside the body. Each
 * uppercase tag becomes a `renders` edge from the enclosing component to
 * the tag's declaration. HTML elements (lowercase tags) and fragments are
 * skipped — they're not relationships in our graph sense.
 *
 *   <Foo />               → renders edge to Foo
 *   <Tabs.Panel />        → renders edge to Panel (rightmost identifier)
 *   <div /> / <>...</>    → ignored
 */
function extractJsxEdges(
  body: CallableBody,
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
): EdgeInsert[] {
  const out: EdgeInsert[] = [];
  body.forEachDescendant((node) => {
    if (Node.isJsxOpeningElement(node) || Node.isJsxSelfClosingElement(node)) {
      const edge = resolveJsxTarget(node, sourceQualified, filePath, repoRoot);
      if (edge) out.push(edge);
    }
  });
  return out;
}

function resolveJsxTarget(
  el: import('ts-morph').JsxOpeningElement | import('ts-morph').JsxSelfClosingElement,
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
): EdgeInsert | null {
  const tagName = el.getTagNameNode();
  const tagText = tagName.getText();

  // Three tag shapes worth distinguishing:
  //   1. <div>            — HTML element, skip
  //   2. <Foo>            — bare component reference
  //   3. <Foo.Bar>        — compound component (PascalCase root)
  //   4. <m.div>          — namespace import (lowercase root). Common in
  //                          framer-motion, styled-components, etc. The
  //                          interesting edge target is the ROOT (`m`)
  //                          which resolves to the imported namespace,
  //                          not the leaf (which is just a tag selector).
  const isMember = Node.isPropertyAccessExpression(tagName);

  if (isMember) {
    const root = leftmostIdentifier(tagName);
    if (!root) return null;
    const rootText = root.getText();
    const rootFirst = rootText[0] ?? '';
    const rootIsLowercase =
      rootFirst === rootFirst.toLowerCase() &&
      rootFirst !== rootFirst.toUpperCase();
    if (rootIsLowercase) {
      // Namespace pattern: <m.div>. Resolve the ROOT and emit a renders
      // edge to it. One edge per usage; multiple <m.div>/<m.section> in
      // the same component get one edge each so trace_flow still sees
      // every line.
      const symbol = root.getSymbol();
      const resolved = resolveSymbolToQualifiedName(symbol, repoRoot);
      if (!resolved) return null; // unresolvable lowercase identifier — skip
      let targetQualified: string;
      let confidence: Confidence;
      if (resolved === 'EXTERNAL') {
        const pkg = packageNameFromSymbol(symbol);
        if (!pkg) return null; // can't pin a package; not worth INFERRED on a lowercase root
        targetQualified = `${pkg}::${rootText}`;
        confidence = 'INFERRED';
      } else {
        targetQualified = resolved;
        confidence = 'EXTRACTED';
      }
      return {
        kind: 'renders',
        source_qualified: sourceQualified,
        target_qualified: targetQualified,
        file_path: filePath,
        line: el.getStartLineNumber(),
        confidence,
        extra: { tag: tagText, namespace: true },
      };
    }
    // Fall through to compound-component handling below (uppercase root).
  } else {
    // Bare-identifier tag: skip lowercase HTML elements.
    const firstChar = tagText[0] ?? '';
    if (
      firstChar === firstChar.toLowerCase() &&
      firstChar !== firstChar.toUpperCase()
    ) {
      return null;
    }
  }

  const bareName = bareJsxName(tagText);
  if (!bareName) return null;

  const symbol = tagName.getSymbol();
  const resolved = resolveSymbolToQualifiedName(symbol, repoRoot);

  // For JSX specifically, third-party components are first-class to "what
  // does this page render" — we emit an INFERRED edge with a package-
  // qualified target like `next/link::Link` instead of dropping. (For
  // `calls`, library calls stay filtered because the graph would drown in
  // `console.log` noise.)
  let targetQualified: string;
  let confidence: Confidence;
  if (resolved === 'EXTERNAL') {
    const pkg = packageNameFromSymbol(symbol);
    targetQualified = pkg ? `${pkg}::${bareName}` : bareName;
    confidence = 'INFERRED';
  } else {
    targetQualified = resolved ?? bareName;
    confidence = resolved ? 'EXTRACTED' : 'INFERRED';
  }

  return {
    kind: 'renders',
    source_qualified: sourceQualified,
    target_qualified: targetQualified,
    file_path: filePath,
    line: el.getStartLineNumber(),
    confidence,
  };
}

/**
 * Walk a property-access chain to its leftmost identifier. For `a.b.c`,
 * returns the `a` Identifier. Returns null if the leftmost is not an
 * Identifier (e.g. a `this` expression, a call result, etc.).
 */
function leftmostIdentifier(
  expr: import('ts-morph').Node,
): import('ts-morph').Identifier | null {
  let cur: import('ts-morph').Node = expr;
  while (Node.isPropertyAccessExpression(cur)) {
    cur = cur.getExpression();
  }
  return Node.isIdentifier(cur) ? cur : null;
}

/**
 * Extract the npm-package name from a symbol whose declaration lives in
 * node_modules. Walks the declaration's path: the segment immediately
 * after `node_modules/` is the package (or `<scope>/<pkg>` for scoped).
 * Returns null if we can't pin one down.
 */
function packageNameFromSymbol(symbol: TsSymbol | undefined): string | null {
  if (!symbol) return null;
  let target: TsSymbol = symbol;
  try {
    const aliased = target.getAliasedSymbol?.();
    if (aliased) target = aliased;
  } catch {
    // ignore
  }
  const decls = target.getDeclarations();
  if (!decls || decls.length === 0) return null;
  const declPath = decls[0]!.getSourceFile().getFilePath();
  const idx = declPath.lastIndexOf('/node_modules/');
  if (idx === -1) return null;
  const tail = declPath.slice(idx + '/node_modules/'.length);
  const parts = tail.split('/');
  if (parts.length === 0 || !parts[0]) return null;
  // Scoped packages: `@scope/pkg/...` → keep first two segments.
  if (parts[0].startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function bareJsxName(tagText: string): string | null {
  // For `Tabs.Panel`, take the rightmost identifier.
  const parts = tagText.split('.');
  const last = parts[parts.length - 1]?.trim();
  return last && /^[A-Z][\w$]*$/.test(last) ? last : null;
}

/** True if the arrow-function body contains any JSX expression. */
function arrowBodyHasJsx(arrow: ArrowFunction | FunctionExpression): boolean {
  let found = false;
  arrow.forEachDescendant((node, traversal) => {
    if (
      Node.isJsxElement(node) ||
      Node.isJsxSelfClosingElement(node) ||
      Node.isJsxFragment(node)
    ) {
      found = true;
      traversal.stop();
    }
  });
  return found;
}

function isInsideDecorator(node: Node): boolean {
  return node.getFirstAncestor((n) => Node.isDecorator(n)) !== undefined;
}

function resolveCallTarget(
  call: CallExpression,
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
): EdgeInsert | null {
  const expr = call.getExpression();
  const bareName = bareCalleeName(call);
  if (!bareName) return null;

  const symbol = expr.getSymbol();
  const resolved = resolveSymbolToQualifiedName(symbol, repoRoot);

  if (resolved === 'EXTERNAL') return null; // node_modules / lib — skip

  const targetQualified = resolved ?? bareName;
  const confidence: Confidence = resolved ? 'EXTRACTED' : 'INFERRED';

  return {
    kind: 'calls',
    source_qualified: sourceQualified,
    target_qualified: targetQualified,
    file_path: filePath,
    line: call.getStartLineNumber(),
    confidence,
  };
}

function resolveNewTarget(
  newExpr: import('ts-morph').NewExpression,
  sourceQualified: string,
  filePath: string,
  repoRoot: string,
): EdgeInsert | null {
  const expr = newExpr.getExpression();
  const bareName = expr.getText().split(/[.<]/)[0]?.trim();
  if (!bareName) return null;

  const symbol = expr.getSymbol();
  const resolved = resolveSymbolToQualifiedName(symbol, repoRoot);

  if (resolved === 'EXTERNAL') return null;

  const targetQualified = resolved ?? bareName;
  const confidence: Confidence = resolved ? 'EXTRACTED' : 'INFERRED';

  return {
    kind: 'calls',
    source_qualified: sourceQualified,
    target_qualified: targetQualified,
    file_path: filePath,
    line: newExpr.getStartLineNumber(),
    confidence,
    extra: { kind: 'constructor' },
  };
}

/**
 * Pull the rightmost identifier name from a call expression — the textual
 * fallback when symbol resolution fails. Works for `foo()`, `a.b.foo()`,
 * `(await x).foo()`, etc.
 */
function bareCalleeName(call: CallExpression): string | null {
  const expr = call.getExpression();
  if (Node.isIdentifier(expr)) return expr.getText();
  if (Node.isPropertyAccessExpression(expr)) {
    return expr.getName();
  }
  // Fall back to the last token of the expression text.
  const text = expr.getText().trim();
  if (!text) return null;
  const m = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(text);
  return m ? m[1]! : null;
}

/**
 * Resolve a symbol to a repo-relative qualified_name. Returns:
 *   - "EXTERNAL"        — declaration is outside the repo (node_modules / lib).
 *                         Caller should skip the edge entirely.
 *   - string            — successfully resolved qualified_name.
 *   - null              — couldn't resolve; caller falls back to bare name.
 */
function resolveSymbolToQualifiedName(
  symbol: TsSymbol | undefined,
  repoRoot: string,
): string | 'EXTERNAL' | null {
  if (!symbol) return null;
  // Aliased symbols (re-exports) — chase to the original.
  let target: TsSymbol = symbol;
  try {
    const aliased = target.getAliasedSymbol?.();
    if (aliased) target = aliased;
  } catch {
    // ignore — some symbols don't support alias chasing
  }

  const decls = target.getDeclarations();
  if (!decls || decls.length === 0) return null;
  const decl = decls[0]!;
  const declSourceFile = decl.getSourceFile();
  const declFilePath = declSourceFile.getFilePath();

  // Skip anything outside the repo (TS lib, node_modules, etc.).
  if (
    declFilePath.includes('/node_modules/') ||
    !declFilePath.startsWith(repoRoot)
  ) {
    return 'EXTERNAL';
  }

  const declRel = toRelativePosix(declFilePath, repoRoot);

  // Method declaration → find enclosing class for the qualified prefix.
  if (Node.isMethodDeclaration(decl)) {
    const cls = decl.getFirstAncestor((n): n is ClassDeclaration =>
      Node.isClassDeclaration(n),
    );
    const className = cls?.getName();
    const methodName = decl.getName();
    if (className && methodName) {
      return `${declRel}::${className}.${methodName}`;
    }
    return null;
  }

  // Plain function declaration.
  if (Node.isFunctionDeclaration(decl)) {
    const fnName = decl.getName();
    if (fnName) return `${declRel}::${fnName}`;
    return null;
  }

  // Class declaration (most often hit by `new X()` constructor calls).
  if (Node.isClassDeclaration(decl)) {
    const className = decl.getName();
    if (className) return `${declRel}::${className}`;
    return null;
  }

  // Other declaration kinds (variable holding a function, arrow expression
  // bound to a const, etc.) — emit the source file qualified prefix + symbol
  // name if we can derive one. Otherwise null so caller falls back.
  const name = target.getName();
  if (name) return `${declRel}::${name}`;
  return null;
}
