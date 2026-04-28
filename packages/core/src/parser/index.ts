export { TypeScriptAdapter } from './typescript.js';
export type {
  LanguageAdapter,
  ParsedFile,
  AnnotationArgs,
} from './language-adapter.js';
export {
  isDecoratorFactory,
  isComposesPartial,
  getComposes,
  readEdgeDecoratorName,
} from './typescript-extra.js';
export type { ComposedEntry } from './typescript-extra.js';
export { adapterFor, defaultAdapters } from './registry.js';
