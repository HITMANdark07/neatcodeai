import { describe, expect, it } from 'vitest';
import { proposeRuleFromPrompt } from './propose.js';

describe('classifier (rule-language detection)', () => {
  it.each([
    'all classes with @Controller must have @UseGuards',
    "from now on, files in dto/ should end with .dto.ts",
    'never import @internal from outside the package',
    'classes should end in Controller',
    'we no longer allow direct DB access',
  ])('detects: %s', (prompt) => {
    expect(proposeRuleFromPrompt(prompt).detected).toBe(true);
  });

  it.each([
    'how does authentication work?',
    'list the controllers',
    'what is BookingService?',
    'find all uses of @Inject',
  ])('does NOT detect: %s', (prompt) => {
    expect(proposeRuleFromPrompt(prompt).detected).toBe(false);
  });
});

describe('decorator-required extraction', () => {
  it('extracts "all classes with @X must have @Y"', () => {
    const r = proposeRuleFromPrompt('all classes with @Controller must have @UseGuards');
    expect(r.proposed_rule).not.toBeNull();
    expect(r.proposed_rule!.id).toBe('decorator-required:Controller->UseGuards');
    expect(r.proposed_rule!.primitive).toBe('decorator-required');
  });

  it('extracts "@X classes must use @Y"', () => {
    const r = proposeRuleFromPrompt('@Controller classes must use @ApiTags');
    expect(r.proposed_rule?.id).toBe('decorator-required:Controller->ApiTags');
  });

  it.each([
    'all classes with @Controller must also have @UseGuards',
    'classes with @Controller should always have @UseGuards',
    '@Controller classes need to have @UseGuards',
    'classes with @Controller must definitely include @UseGuards',
    '@Controller classes have to use @UseGuards',
    'classes with @Controller should now have @UseGuards',
    // Regression: `class` (singular) — earlier `classes?` regex required `classe` minimum.
    'class with @Controller must have @UseGuards',
    '@Controller class must have @UseGuards',
    // Regression: `has to` modal — earlier MODAL only had `have to`.
    'classes with @Controller has to have @UseGuards',
    '@Controller classes has to use @UseGuards',
  ])('extracts permissive phrasing: %s', (prompt) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.proposed_rule?.id).toBe('decorator-required:Controller->UseGuards');
  });

  it('skips self-rules (X === Y)', () => {
    const r = proposeRuleFromPrompt('classes with @Controller should have @Controller');
    // First pattern doesn't match (self-rule filtered); falls through to others.
    if (r.proposed_rule && r.proposed_rule.primitive === 'decorator-required') {
      expect(r.proposed_rule.when.decorators_include?.[0]).not.toBe(
        r.proposed_rule.must.decorator,
      );
    }
  });
});

describe('decorator-required extraction (method-level, parent_has_annotation)', () => {
  it('extracts "every <X> method must have @Y" → parent_has_annotation', () => {
    const r = proposeRuleFromPrompt('every controller method must have @Throttle going forward');
    expect(r.proposed_rule).not.toBeNull();
    const rule = r.proposed_rule!;
    expect(rule.primitive).toBe('decorator-required');
    expect(rule.id).toBe('decorator-required:method:Controller>>Throttle');
    expect(rule.when.kind).toBe('method');
    expect(rule.when.parent_has_annotation).toEqual(['Controller']);
    if (rule.primitive === 'decorator-required') {
      expect(rule.must.decorator).toBe('Throttle');
    }
  });

  it('extracts "all <X> methods need to use @Y"', () => {
    const r = proposeRuleFromPrompt('all controller methods need to use @UseGuards');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>UseGuards');
    expect(r.proposed_rule?.when.parent_has_annotation).toEqual(['Controller']);
  });

  it('extracts "@<X> methods must have @Y"', () => {
    const r = proposeRuleFromPrompt('@Controller methods must have @Throttle');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>Throttle');
  });

  it('extracts "<x> methods should always include @Y" (lowercase trigger)', () => {
    const r = proposeRuleFromPrompt('controller methods should always include @ApiTags');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>ApiTags');
  });

  it('extracts "every method on @<X> classes must have @Y"', () => {
    const r = proposeRuleFromPrompt('every method on @Controller classes must have @Throttle');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>Throttle');
  });

  it('extracts singular "class" form (regression)', () => {
    const r = proposeRuleFromPrompt('methods on @Controller class should have @Throttle');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>Throttle');
  });

  it('extracts "has to" modal at method level (regression)', () => {
    const r = proposeRuleFromPrompt('every controller method has to have @Throttle');
    expect(r.proposed_rule?.id).toBe('decorator-required:method:Controller>>Throttle');
  });

  it.each([
    ['every API endpoint should be documented with @ApiOperation',
      'decorator-required:method:Controller>>ApiOperation'],
    ['all API endpoints must have @ApiOperation',
      'decorator-required:method:Controller>>ApiOperation'],
    ['every endpoint should have @Throttle',
      'decorator-required:method:Controller>>Throttle'],
    ['every route handler must have @UseGuards',
      'decorator-required:method:Controller>>UseGuards'],
    ['all route handlers should be annotated with @ApiOperation',
      'decorator-required:method:Controller>>ApiOperation'],
  ])('extracts "API endpoint" / "route handler" synonyms (S8 regression): %s', (prompt, expectedId) => {
    expect(proposeRuleFromPrompt(prompt).proposed_rule?.id).toBe(expectedId);
  });

  it.each([
    'every controller and resolver method must have @UseGuards',
    'every controller or resolver method must have @UseGuards',
    'all controller and service methods must have @Throttle',
  ])('refuses compound parent subjects, returns null instead of partial-parse (S32 regression): %s', (prompt) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.detected).toBe(true);
    expect(r.proposed_rule).toBeNull();
  });

  it.each([
    ['standardize on @Throttle for every controller method going forward',
      'decorator-required:method:Controller>>Throttle'],
    ['let\'s standardize on @ApiOperation for all controller methods',
      'decorator-required:method:Controller>>ApiOperation'],
    ['standardize on @UseGuards for every resolver method',
      'decorator-required:method:Resolver>>UseGuards'],
  ])('extracts "standardize on @X for <subject>" form (S1 regression): %s', (prompt, expectedId) => {
    expect(proposeRuleFromPrompt(prompt).proposed_rule?.id).toBe(expectedId);
  });

  it.each([
    ['EVERY CONTROLLER METHOD MUST HAVE @THROTTLE', 'Controller', 'Throttle'],
    ['ALL CONTROLLER METHODS NEED TO USE @USEGUARDS', 'Controller', 'Useguards'],
    ['Every Controller Method Must Have @Throttle', 'Controller', 'Throttle'],
  ])('normalizes case in trigger + required: %s', (prompt, parent, required) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.proposed_rule?.id).toBe(`decorator-required:method:${parent}>>${required}`);
    expect(r.proposed_rule?.when.parent_has_annotation).toEqual([parent]);
  });

  it('preserves short acronym decorator names (API, DTO) — does not lowercase them', () => {
    const r = proposeRuleFromPrompt('every API method must have @DTO');
    // 3-char all-caps tokens are left as-typed (they're likely intentional acronyms).
    expect(r.proposed_rule?.id).toBe('decorator-required:method:API>>DTO');
  });

  it('skips method self-rules (parent annotation == required decorator)', () => {
    const r = proposeRuleFromPrompt('@Controller methods must have @Controller');
    if (r.proposed_rule && r.proposed_rule.primitive === 'decorator-required') {
      const parents = r.proposed_rule.when.parent_has_annotation;
      const required =
        r.proposed_rule.must.decorator;
      // If a method-rule was emitted, the parent annotation and the required
      // decorator must differ.
      if (parents && parents.length > 0) {
        expect(parents[0]).not.toBe(required);
      }
    }
  });
});

describe('annotation-forbidden extraction', () => {
  it.each([
    ['classes with @Controller must not have @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
    ['all classes with @Controller should never carry @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
    ['@Controller classes must not use @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
    ['@Controller classes should never have @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
    ['forbid @Deprecated on @Controller classes', 'annotation-forbidden:Controller>>!Deprecated'],
    ['ban @Deprecated on @Controller classes', 'annotation-forbidden:Controller>>!Deprecated'],
    ['@Controller classes are forbidden from having @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
    ['@Controller classes are banned from carrying @Deprecated', 'annotation-forbidden:Controller>>!Deprecated'],
  ])('extracts: %s', (prompt, expectedId) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.proposed_rule?.id).toBe(expectedId);
    expect(r.proposed_rule?.primitive).toBe('annotation-forbidden');
  });

  it('skips self-rules (trigger == forbidden)', () => {
    const r = proposeRuleFromPrompt('classes with @Foo must not have @Foo');
    if (r.proposed_rule && r.proposed_rule.primitive === 'annotation-forbidden') {
      expect(r.proposed_rule.when.decorators_include?.[0]).not.toBe(r.proposed_rule.must.annotation_absent);
    }
  });

  it('does not match a positive (required) phrasing as forbidden', () => {
    // "must have" without negation should fall through to extractDecoratorRequired,
    // not get caught here.
    const r = proposeRuleFromPrompt('all classes with @Controller must have @UseGuards');
    expect(r.proposed_rule?.primitive).toBe('decorator-required');
  });
});

describe('import-forbidden extraction', () => {
  it.each([
    ['never import from packages/internal',
      'import-forbidden:**->packages/internal/**', '**', 'packages/internal/**'],
    ['files in apps/api must not import from packages/internal',
      'import-forbidden:apps/api/**->packages/internal/**', 'apps/api/**', 'packages/internal/**'],
    ['files in apps/api/** must not import from packages/internal/**',
      'import-forbidden:apps/api/**->packages/internal/**', 'apps/api/**', 'packages/internal/**'],
    ['apps/api/** must not import from packages/internal/**',
      'import-forbidden:apps/api/**->packages/internal/**', 'apps/api/**', 'packages/internal/**'],
    ['apps/api/** should never import packages/internal/**',
      'import-forbidden:apps/api/**->packages/internal/**', 'apps/api/**', 'packages/internal/**'],
    ['forbid imports from packages/internal/** in apps/api/**',
      'import-forbidden:apps/api/**->packages/internal/**', 'apps/api/**', 'packages/internal/**'],
  ])('extracts: %s', (prompt, expectedId, expectedSource, expectedTarget) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.proposed_rule?.id).toBe(expectedId);
    expect(r.proposed_rule?.primitive).toBe('import-forbidden');
    expect(r.proposed_rule?.when.source_glob).toBe(expectedSource);
    if (r.proposed_rule && r.proposed_rule.primitive === 'import-forbidden') {
      expect(r.proposed_rule.must.target_glob_forbidden).toBe(expectedTarget);
    }
  });

  it('does NOT match ordinary "import" mentions in conversation', () => {
    expect(proposeRuleFromPrompt('what does this file import?').proposed_rule).toBeNull();
    expect(proposeRuleFromPrompt('show me the imports of HealthController').detected).toBe(false);
  });
});

describe('edge-forbidden extraction', () => {
  it.each([
    ['controllers must not call repositories', 'edge-forbidden:Controller-calls->Repository', 'calls'],
    ['controllers must not depend on repositories', 'edge-forbidden:Controller-calls->Repository', 'calls'],
    ['controllers should never call repositories', 'edge-forbidden:Controller-calls->Repository', 'calls'],
    ['controllers must not extend services', 'edge-forbidden:Controller-extends->Service', 'extends'],
    ['controllers must not implement repositories', 'edge-forbidden:Controller-implements->Repository', 'implements'],
    ['controllers must not inject repositories', 'edge-forbidden:Controller-injects->Repository', 'injects'],
    ['@Controller classes must not call @Repository classes', 'edge-forbidden:Controller-calls->Repository', 'calls'],
    ['controllers are forbidden from calling repositories', 'edge-forbidden:Controller-calls->Repository', 'calls'],
  ])('extracts: %s', (prompt, expectedId, expectedEdge) => {
    const r = proposeRuleFromPrompt(prompt);
    expect(r.proposed_rule?.id).toBe(expectedId);
    expect(r.proposed_rule?.primitive).toBe('edge-forbidden');
    if (r.proposed_rule && r.proposed_rule.primitive === 'edge-forbidden') {
      expect(r.proposed_rule.must.edge_kind_forbidden).toBe(expectedEdge);
    }
  });

  it('skips self-rule (source noun == target noun)', () => {
    const r = proposeRuleFromPrompt('controllers must not call controllers');
    if (r.proposed_rule && r.proposed_rule.primitive === 'edge-forbidden') {
      expect(r.proposed_rule.when.decorators_include?.[0]).not.toBe(
        r.proposed_rule.must.target_decorators_include?.[0],
      );
    }
  });
});

describe('naming-pattern extraction', () => {
  it('extracts "classes with @X must end with Y"', () => {
    const r = proposeRuleFromPrompt('classes with @Controller must end with Controller');
    expect(r.proposed_rule?.id).toBe('naming-pattern:Controller->suffix:Controller');
    expect(r.proposed_rule?.primitive).toBe('naming-pattern');
  });

  it('extracts "@X classes should end in Y"', () => {
    const r = proposeRuleFromPrompt('@Module classes should end in Module');
    expect(r.proposed_rule?.id).toBe('naming-pattern:Module->suffix:Module');
  });

  it.each([
    ['classes with @Module should end with the word Module', 'naming-pattern:Module->suffix:Module'],
    ['@Module classes should end with the suffix Module', 'naming-pattern:Module->suffix:Module'],
    ['classes with @Module must end in the string Module', 'naming-pattern:Module->suffix:Module'],
    ['@Service classes should end with a name like Service', 'naming-pattern:Service->suffix:Service'],
    ['@Controller classes should end with the token Controller', 'naming-pattern:Controller->suffix:Controller'],
  ])('strips filler phrases (regression for "the word X"): %s', (prompt, expectedId) => {
    expect(proposeRuleFromPrompt(prompt).proposed_rule?.id).toBe(expectedId);
  });

  it.each([
    ['we should make all classes with @Service end with Service', 'naming-pattern:Service->suffix:Service'],
    ['let\'s make all classes with @Controller end with Controller', 'naming-pattern:Controller->suffix:Controller'],
    ['make classes with @Module end with the word Module', 'naming-pattern:Module->suffix:Module'],
  ])('extracts "make <subject> end with <suffix>" verbose form (S14 regression): %s', (prompt, expectedId) => {
    expect(proposeRuleFromPrompt(prompt).proposed_rule?.id).toBe(expectedId);
  });
});

describe('folder-naming extraction', () => {
  it('extracts "files in <folder>/ must end with .<ext>"', () => {
    const r = proposeRuleFromPrompt('files in dto/ must end with .dto.ts');
    expect(r.proposed_rule?.id).toBe('folder-naming:dto->.dto.ts');
    expect(r.proposed_rule?.primitive).toBe('folder-naming-convention');
  });

  it('extracts "files in <folder>/ should end with <suffix>" (no leading dot — only matches starting-with-dot patterns)', () => {
    // Without leading dot the regex requires a "." at the start, so this
    // shouldn't match — language detected, but extractor punts.
    const r = proposeRuleFromPrompt('files in entities/ must end with entity.ts');
    expect(r.detected).toBe(true);
    expect(r.proposed_rule).toBeNull();
  });
});

describe('graceful fallback', () => {
  it('returns null + helpful message when language is detected but no pattern fits', () => {
    const r = proposeRuleFromPrompt('we should refactor this module');
    expect(r.detected).toBe(true);
    expect(r.proposed_rule).toBeNull();
    expect(r.message.toLowerCase()).toContain('could not structure');
  });
});
