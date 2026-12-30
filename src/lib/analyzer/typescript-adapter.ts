import ts from 'typescript';
import {
  TraceEntity,
  TraceRelationship,
  EntityKind,
  SourceLocation,
  AnalysisWarning,
  FileRecord,
} from '../types/trace';

export interface FileAnalysisOutput {
  fileEntity: TraceEntity;
  entities: TraceEntity[];
  relationships: TraceRelationship[];
  imports: FileImport[];
  exports: FileExport[];
  warnings: AnalysisWarning[];
  unresolvedCalls: { name: string; location: SourceLocation; reason: string }[];
  /** Top-level names in this file: what each one declares or imports. */
  moduleScope: Map<string, SymbolRoot>;
  /** Variable entity ID -> class of the instance it holds. */
  instanceTypes: Map<string, SymbolRoot>;
  /** Class entity ID -> class it extends. */
  baseClasses: Map<string, SymbolRoot>;
  /** Method entity ID -> owning class and bare method name. */
  classMembers: Map<string, { classId: string; name: string }>;
  /** What each relationship points at, resolved across files by SymbolResolver. */
  symbolRefs: Map<TraceRelationship, SymbolRef>;
}

export type SymbolRoot =
  | { kind: 'entity'; entityId: string }
  | { kind: 'import'; sourceModule: string; importedName: string };

export interface SymbolRef {
  root: SymbolRoot;
  /** Property accessed on the root, e.g. `createOrder` in `orderService.createOrder()`. */
  member?: string;
  /** Name as written at the use site. */
  label: string;
  /**
   * call: invocation; jsx: rendered element; self: `this.x()` or `super.x()`;
   * reference: function passed around as a value, kept only when it resolves exactly.
   */
  mode: 'call' | 'jsx' | 'self' | 'reference';
}

export interface FileImport {
  sourceModule: string; // e.g. './db' or 'express'
  specifiers: { importedName: string; localName: string; isDefault: boolean; isNamespace: boolean }[];
  location: SourceLocation;
}

export interface FileExport {
  /** '*' for `export * from` */
  exportedName: string;
  localName: string;
  isDefault: boolean;
  location: SourceLocation;
  /** Set for re-exports: the module that provides `localName`. */
  sourceModule?: string;
  /** Set for `export default new Service()`. */
  instanceOf?: SymbolRoot;
}

/** A name declared in some lexical scope. */
interface Declaration {
  root?: SymbolRoot;
  entity?: TraceEntity;
  isModuleLevel: boolean;
  type?: ts.TypeNode;
  initializer?: ts.Expression;
}

/** Runtime globals: calls on them are never missing project links. */
const GLOBAL_OBJECTS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Promise', 'Date',
  'Symbol', 'Reflect', 'Intl', 'BigInt', 'RegExp', 'Error', 'Buffer', 'URL', 'process', 'window',
  'document', 'navigator', 'localStorage', 'sessionStorage', 'performance', 'crypto', 'globalThis',
]);

/**
 * TypeScript and JavaScript AST Analysis Adapter using TypeScript Compiler API
 */
export class TypeScriptAdapter {
  supports(filePath: string): boolean {
    const ext = filePath.toLowerCase();
    return (
      ext.endsWith('.ts') ||
      ext.endsWith('.tsx') ||
      ext.endsWith('.js') ||
      ext.endsWith('.jsx') ||
      ext.endsWith('.mjs') ||
      ext.endsWith('.cjs')
    );
  }

  analyzeFile(fileRecord: FileRecord): FileAnalysisOutput {
    const { path: filePath, content } = fileRecord;
    const scriptKind = this.getScriptKind(filePath);

    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true, // setParentNodes = true
      scriptKind
    );

    const entities: TraceEntity[] = [];
    const relationships: TraceRelationship[] = [];
    const imports: FileImport[] = [];
    const exports: FileExport[] = [];
    const warnings: AnalysisWarning[] = [];
    const unresolvedCalls: { name: string; location: SourceLocation; reason: string }[] = [];
    const nodeToEntity = new WeakMap<ts.Node, TraceEntity>();
    // Plain variables are kept apart from nodeToEntity: they are not callers
    const variableEntities = new Map<ts.Node, TraceEntity>();
    const symbolRefs: FileAnalysisOutput['symbolRefs'] = new Map();
    const classMembers: FileAnalysisOutput['classMembers'] = new Map();
    const baseClassNodes: { classId: string; expression: ts.Expression }[] = [];
    const defaultInstances: { exported: FileExport; expression: ts.NewExpression }[] = [];
    const scopes = new Map<ts.Node, Map<string, Declaration>>();

    const declare = (scope: ts.Node, name: string, declaration: Omit<Declaration, 'isModuleLevel'>) => {
      let names = scopes.get(scope);
      if (!names) scopes.set(scope, (names = new Map()));
      names.set(name, { ...declaration, isModuleLevel: scope === sourceFile });
    };

    const entityRoot = (entity: TraceEntity): SymbolRoot => ({ kind: 'entity', entityId: entity.id });

    const lookup = (name: string, from: ts.Node): Declaration | undefined => {
      for (let node: ts.Node | undefined = from; node; node = node.parent) {
        const found = scopes.get(node)?.get(name);
        if (found) return found;
      }
      return undefined;
    };

    const lines = content.split('\n');

    // 1. File Entity
    const fileLoc: SourceLocation = {
      filePath,
      startLine: 1,
      endLine: lines.length || 1,
      startColumn: 1,
      endColumn: (lines[lines.length - 1] || '').length + 1,
    };

    const fileEntity: TraceEntity = {
      id: `${filePath}#file#${filePath}#1`,
      name: filePath.split('/').pop() || filePath,
      kind: 'file',
      filePath,
      location: fileLoc,
      isExported: true,
      snippet: lines.slice(0, 10).join('\n'),
      metadata: {
        totalLines: lines.length,
        sizeBytes: fileRecord.size,
      },
    };

    // Helper to get SourceLocation from ts.Node
    const getLocation = (node: ts.Node): SourceLocation => {
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      return {
        filePath,
        startLine: start.line + 1,
        endLine: end.line + 1,
        startColumn: start.character + 1,
        endColumn: end.character + 1,
      };
    };

    const getSnippet = (node: ts.Node, maxLines = 15): string => {
      const loc = getLocation(node);
      const excerpt = lines.slice(loc.startLine - 1, loc.endLine).slice(0, maxLines).join('\n');
      return excerpt.trim();
    };

    // Helper to extract JSDoc
    const getJSDoc = (node: ts.Node): string | undefined => {
      const nodeWithJsDoc = node as ts.Node & { jsDoc?: { comment?: string | unknown[] }[] };
      const jsDoc = nodeWithJsDoc.jsDoc;
      if (jsDoc && jsDoc.length > 0) {
        const comment = jsDoc[0].comment;
        if (typeof comment === 'string') return comment;
        if (Array.isArray(comment)) {
          return comment
            .map((c: unknown) => (typeof c === 'object' && c !== null && 'text' in c ? String((c as { text: unknown }).text) : ''))
            .join('');
        }
      }
      return undefined;
    };

    // Helper to extract parameters
    const extractParameters = (params: ts.NodeArray<ts.ParameterDeclaration>) => {
      return params.map((p) => {
        const name = p.name.getText(sourceFile);
        const type = p.type ? p.type.getText(sourceFile) : undefined;
        const defaultValue = p.initializer ? p.initializer.getText(sourceFile) : undefined;
        return { name, type, defaultValue };
      });
    };

    // Detect Express / Router / Next.js routes
    const detectRoute = (node: ts.Node): TraceEntity | null => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isPropertyAccessExpression(expr)) {
          const methodName = expr.name.text.toLowerCase();
          const httpMethods = ['get', 'post', 'put', 'patch', 'delete', 'use', 'all'];
          if (httpMethods.includes(methodName) && node.arguments.length >= 2) {
            const firstArg = node.arguments[0];
            let routePath = '';
            if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
              routePath = firstArg.text;
            } else {
              routePath = firstArg.getText(sourceFile);
            }

            const loc = getLocation(node);
            const routeEntity: TraceEntity = {
              id: `${filePath}#route#${methodName.toUpperCase()} ${routePath}#${loc.startLine}`,
              name: `${methodName.toUpperCase()} ${routePath}`,
              kind: 'route',
              filePath,
              location: loc,
              snippet: getSnippet(node, 6),
              isExported: true,
              framework: 'express',
              metadata: {
                httpMethod: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL', 'USE'].includes(methodName.toUpperCase())
                  ? (methodName.toUpperCase() as NonNullable<TraceEntity['metadata']>['httpMethod'])
                  : undefined,
                routePath,
              },
            };
            return routeEntity;
          }
        }
      }
      return null;
    };

    // Detect Database operations (Prisma, Mongoose, SQL)
    const detectDbOperation = (node: ts.CallExpression): TraceEntity | null => {
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr)) {
        const opName = expr.name.text;
        const targetExpr = expr.expression;

        // Prisma pattern: prisma.<model>.<op>(...)
        if (ts.isPropertyAccessExpression(targetExpr)) {
          const clientName = targetExpr.expression.getText(sourceFile).toLowerCase();
          if (clientName === 'prisma' || clientName.endsWith('prisma')) {
            const modelName = targetExpr.name.text;
            const loc = getLocation(node);
            return {
              id: `${filePath}#db_query#prisma.${modelName}.${opName}#${loc.startLine}`,
              name: `prisma.${modelName}.${opName}`,
              kind: 'db_query',
              filePath,
              location: loc,
              snippet: getSnippet(node, 4),
              isExported: false,
              framework: 'prisma',
              metadata: {
                dbModel: modelName,
                dbOperation: opName,
              },
            };
          }
        }

        // Generic db query: db.query(...) or pool.query(...)
        const objText = targetExpr.getText(sourceFile).toLowerCase();
        if ((objText === 'db' || objText === 'pool' || objText === 'client') && opName === 'query') {
          const loc = getLocation(node);
          return {
            id: `${filePath}#db_query#${objText}.query#${loc.startLine}`,
            name: `${objText}.query`,
            kind: 'db_query',
            filePath,
            location: loc,
            snippet: getSnippet(node, 4),
            isExported: false,
            metadata: {
              dbOperation: 'query',
            },
          };
        }
      }
      return null;
    };

    // Pass 1: Collect Imports, Exports, and Declarations
    const visitDeclarations = (node: ts.Node) => {
      // Identifiers, literals and tokens are most of the tree and never declare or call anything
      if (node.kind < ts.SyntaxKind.FirstNode) return;

      // Every variable and parameter is declared, even without an entity, so that it
      // shadows same-named symbols from outer scopes
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
        const scope = ts.isParameter(node) ? node.parent : enclosingScope(node);
        if (ts.isIdentifier(node.name)) {
          const entity = variableEntities.get(node) || (node.initializer && nodeToEntity.get(unwrapWrappedFunction(node.initializer)));
          declare(scope, node.name.text, {
            root: entity && entityRoot(entity),
            entity,
            type: node.type,
            initializer: node.initializer,
          });
        } else {
          for (const name of bindingNames(node.name)) declare(scope, name, {});
        }
      }

      // export default foo; / export default memo(Foo); / export default new Service();
      if (ts.isExportAssignment(node) && !node.isExportEquals) {
        const value = unwrapExpression(node.expression);
        const exported: FileExport = {
          exportedName: 'default',
          localName: '',
          isDefault: true,
          location: getLocation(node),
        };
        if (ts.isNewExpression(value)) {
          defaultInstances.push({ exported, expression: value });
          exports.push(exported);
        } else {
          let inner: ts.Expression = value;
          while (ts.isCallExpression(inner) && inner.arguments.length > 0) {
            inner = unwrapExpression(inner.arguments[0]);
          }
          if (ts.isIdentifier(inner)) exports.push({ ...exported, localName: inner.text });
        }
      }

      // Import declarations
      if (ts.isImportDeclaration(node)) {
        const moduleSpecifier = node.moduleSpecifier;
        if (ts.isStringLiteral(moduleSpecifier)) {
          const sourceModule = moduleSpecifier.text;
          const loc = getLocation(node);
          const specifiers: FileImport['specifiers'] = [];

          const importClause = node.importClause;
          if (importClause) {
            if (importClause.name) {
              // Default import
              const localName = importClause.name.text;
              specifiers.push({
                importedName: 'default',
                localName,
                isDefault: true,
                isNamespace: false,
              });
              declare(sourceFile, localName, { root: { kind: 'import', sourceModule, importedName: 'default' } });
            }
            if (importClause.namedBindings) {
              if (ts.isNamespaceImport(importClause.namedBindings)) {
                // Namespace import * as foo
                const localName = importClause.namedBindings.name.text;
                specifiers.push({
                  importedName: '*',
                  localName,
                  isDefault: false,
                  isNamespace: true,
                });
                declare(sourceFile, localName, { root: { kind: 'import', sourceModule, importedName: '*' } });
              } else if (ts.isNamedImports(importClause.namedBindings)) {
                for (const element of importClause.namedBindings.elements) {
                  const importedName = element.propertyName ? element.propertyName.text : element.name.text;
                  const localName = element.name.text;
                  specifiers.push({
                    importedName,
                    localName,
                    isDefault: false,
                    isNamespace: false,
                  });
                  declare(sourceFile, localName, { root: { kind: 'import', sourceModule, importedName } });
                }
              }
            }
          }

          imports.push({ sourceModule, specifiers, location: loc });
        }
      }

      // Export declarations
      if (ts.isExportDeclaration(node)) {
        const loc = getLocation(node);
        const sourceModule =
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
        if (!node.exportClause) {
          exports.push({ exportedName: '*', localName: '*', isDefault: false, location: loc, sourceModule });
        } else if (ts.isNamespaceExport(node.exportClause)) {
          exports.push({ exportedName: node.exportClause.name.text, localName: '*', isDefault: false, location: loc, sourceModule });
        } else {
          for (const el of node.exportClause.elements) {
            const localName = el.propertyName ? el.propertyName.text : el.name.text;
            const exportedName = el.name.text;
            exports.push({ exportedName, localName, isDefault: exportedName === 'default', location: loc, sourceModule });
          }
        }
      }

      // Function Declarations
      if (ts.isFunctionDeclaration(node) && node.name) {
        const name = node.name.text;
        const loc = getLocation(node);
        const isExported = hasExportModifier(node);
        const isAsync = !!(node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
        const params = extractParameters(node.parameters);
        const returnType = node.type ? node.type.getText(sourceFile) : undefined;
        const docstring = getJSDoc(node);

        const isNextRoute =
          isExported &&
          (filePath.endsWith('/route.ts') || filePath.endsWith('/route.js') || filePath.endsWith('\\route.ts') || filePath.endsWith('\\route.js')) &&
          ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(name);

        const isHook = name.startsWith('use') && name.length > 3 && name[3] === name[3].toUpperCase();
        const isComponent = !isNextRoute && !isHook && name[0] === name[0].toUpperCase() && (filePath.endsWith('.tsx') || filePath.endsWith('.jsx'));

        let kind: EntityKind = 'function';
        let framework: TraceEntity['framework'] = undefined;
        if (isNextRoute) {
          kind = 'route';
          framework = 'nextjs';
        } else if (isHook) {
          kind = 'hook';
          framework = 'react';
        } else if (isComponent) {
          kind = 'component';
          framework = 'react';
        }

        const entityId = `${filePath}#${kind}#${name}#${loc.startLine}`;

        const entity: TraceEntity = {
          id: entityId,
          name: isNextRoute ? `${name} ${filePath}` : name,
          kind,
          filePath,
          location: loc,
          snippet: getSnippet(node, 20),
          docstring,
          parameters: params,
          returnType,
          isExported,
          isAsync,
          framework,
          metadata: isNextRoute
            ? {
                httpMethod: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL', 'USE'].includes(name.toUpperCase())
                  ? (name.toUpperCase() as NonNullable<TraceEntity['metadata']>['httpMethod'])
                  : undefined,
                routePath: filePath,
              }
            : undefined,
        };

        entities.push(entity);
        nodeToEntity.set(node, entity);
        declare(enclosingScope(node), name, { root: entityRoot(entity), entity });

        relationships.push({
          id: `${fileEntity.id}->defines->${entity.id}`,
          sourceId: fileEntity.id,
          targetId: entity.id,
          kind: 'defines',
          confidence: 'statically_resolved',
          location: loc,
        });

        if (isExported) {
          exports.push({ exportedName: name, localName: name, isDefault: hasDefaultModifier(node), location: loc });
        }
      }

      // Variable Declarations (Arrow functions / function expressions / Route assignments)
      if (ts.isVariableStatement(node)) {
        const isExported = hasExportModifier(node);
        const loc = getLocation(node);

        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const varName = decl.name.text;
            // memo(() => ...), forwardRef(() => ...) and useCallback(() => ...) declare the inner function
            const init = unwrapWrappedFunction(decl.initializer);

            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              const fnLoc = getLocation(decl);
              const isAsync = !!(init.modifiers && init.modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
              const params = extractParameters(init.parameters);
              const returnType = init.type ? init.type.getText(sourceFile) : undefined;
              const docstring = getJSDoc(node);

              const isHook = varName.startsWith('use') && varName.length > 3 && varName[3] === varName[3].toUpperCase();
              const isComponent = !isHook && varName[0] === varName[0].toUpperCase() && (filePath.endsWith('.tsx') || filePath.endsWith('.jsx'));

              let kind: EntityKind = 'function';
              let framework: TraceEntity['framework'] = undefined;
              if (isHook) {
                kind = 'hook';
                framework = 'react';
              } else if (isComponent) {
                kind = 'component';
                framework = 'react';
              }

              const entityId = `${filePath}#${kind}#${varName}#${fnLoc.startLine}`;
              const entity: TraceEntity = {
                id: entityId,
                name: varName,
                kind,
                filePath,
                location: fnLoc,
                snippet: getSnippet(node, 20),
                docstring,
                parameters: params,
                returnType,
                isExported,
                isAsync,
                framework,
              };

              entities.push(entity);
              nodeToEntity.set(init, entity);

              relationships.push({
                id: `${fileEntity.id}->defines->${entity.id}`,
                sourceId: fileEntity.id,
                targetId: entity.id,
                kind: 'defines',
                confidence: 'statically_resolved',
                location: fnLoc,
              });

              if (isExported) {
                exports.push({ exportedName: varName, localName: varName, isDefault: hasDefaultModifier(node), location: fnLoc });
              }
            } else {
              // General variable/service instance/client
              const entityId = `${filePath}#variable#${varName}#${loc.startLine}`;
              const entity: TraceEntity = {
                id: entityId,
                name: varName,
                kind: 'variable',
                filePath,
                location: loc,
                snippet: getSnippet(decl, 5),
                isExported,
              };
              entities.push(entity);
              variableEntities.set(decl, entity);
              if (isExported) {
                exports.push({ exportedName: varName, localName: varName, isDefault: false, location: loc });
              }
            }
          }
        }
      }

      // Class Declarations
      if (ts.isClassDeclaration(node) && node.name) {
        const className = node.name.text;
        const loc = getLocation(node);
        const isExported = hasExportModifier(node);
        const docstring = getJSDoc(node);

        const entityId = `${filePath}#class#${className}#${loc.startLine}`;

        const classEntity: TraceEntity = {
          id: entityId,
          name: className,
          kind: 'class',
          filePath,
          location: loc,
          snippet: getSnippet(node, 15),
          docstring,
          isExported,
        };

        entities.push(classEntity);
        nodeToEntity.set(node, classEntity);
        declare(enclosingScope(node), className, { root: entityRoot(classEntity), entity: classEntity });
        if (isExported) {
          exports.push({ exportedName: className, localName: className, isDefault: hasDefaultModifier(node), location: loc });
        }

        relationships.push({
          id: `${fileEntity.id}->defines->${classEntity.id}`,
          sourceId: fileEntity.id,
          targetId: classEntity.id,
          kind: 'defines',
          confidence: 'statically_resolved',
          location: loc,
        });

        // Inheritance: extends
        if (node.heritageClauses) {
          for (const clause of node.heritageClauses) {
            for (const type of clause.types) {
              const baseName = type.expression.getText(sourceFile);
              if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
                classEntity.metadata = { ...classEntity.metadata, baseClass: baseName };
                baseClassNodes.push({ classId: entityId, expression: type.expression });
              }
            }
          }
        }

        // Methods inside class
        for (const member of node.members) {
          // Methods, and arrow functions stored in class properties
          const method = ts.isMethodDeclaration(member)
            ? member
            : ts.isPropertyDeclaration(member) &&
                member.initializer &&
                (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
              ? member.initializer
              : null;
          if (method && member.name) {
            const methodName = member.name.getText(sourceFile);
            const mLoc = getLocation(member);
            const isAsync = !!(method.modifiers && method.modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
            const params = extractParameters(method.parameters);
            const mEntityId = `${filePath}#method#${className}.${methodName}#${mLoc.startLine}`;

            const methodEntity: TraceEntity = {
              id: mEntityId,
              name: `${className}.${methodName}`,
              kind: 'method',
              filePath,
              location: mLoc,
              snippet: getSnippet(member, 15),
              docstring: getJSDoc(member),
              parameters: params,
              isExported,
              isAsync,
              metadata: { className },
            };

            entities.push(methodEntity);
            nodeToEntity.set(method, methodEntity);
            classMembers.set(mEntityId, { classId: entityId, name: methodName });

            relationships.push({
              id: `${classEntity.id}->defines->${methodEntity.id}`,
              sourceId: classEntity.id,
              targetId: methodEntity.id,
              kind: 'defines',
              confidence: 'statically_resolved',
              location: mLoc,
            });
          }
        }
      }

      // Interfaces and Types
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const kind = ts.isInterfaceDeclaration(node) ? 'interface' : 'type_alias';
        const name = node.name.text;
        const scope = enclosingScope(node);
        // A value with the same name wins: only values can be called
        if (!scopes.get(scope)?.has(name)) {
          const entityId = `${filePath}#${kind}#${name}#${getLocation(node).startLine}`;
          declare(scope, name, { root: { kind: 'entity', entityId } });
        }
        if (hasExportModifier(node)) {
          exports.push({ exportedName: name, localName: name, isDefault: hasDefaultModifier(node), location: getLocation(node) });
        }
      }
      if (ts.isInterfaceDeclaration(node)) {
        const name = node.name.text;
        const loc = getLocation(node);
        const entityId = `${filePath}#interface#${name}#${loc.startLine}`;
        entities.push({
          id: entityId,
          name,
          kind: 'interface',
          filePath,
          location: loc,
          snippet: getSnippet(node, 10),
          isExported: hasExportModifier(node),
        });
      }

      if (ts.isTypeAliasDeclaration(node)) {
        const name = node.name.text;
        const loc = getLocation(node);
        const entityId = `${filePath}#type_alias#${name}#${loc.startLine}`;
        entities.push({
          id: entityId,
          name,
          kind: 'type_alias',
          filePath,
          location: loc,
          snippet: getSnippet(node, 10),
          isExported: hasExportModifier(node),
        });
      }

      // Detect Express routes
      const route = detectRoute(node);
      if (route) {
        entities.push(route);
        nodeToEntity.set(node, route);
        relationships.push({
          id: `${fileEntity.id}->defines->${route.id}`,
          sourceId: fileEntity.id,
          targetId: route.id,
          kind: 'defines',
          confidence: 'statically_resolved',
          location: route.location,
        });
      }

      ts.forEachChild(node, visitDeclarations);
    };

    visitDeclarations(sourceFile);

    // Class that an expression or type annotation refers to, if it is a plain name
    const classRootOf = (name: ts.Node): SymbolRoot | undefined =>
      ts.isIdentifier(name) ? lookup(name.text, name)?.root : undefined;

    const instanceRoot = (type?: ts.TypeNode, initializer?: ts.Expression): SymbolRoot | undefined => {
      const value = initializer && unwrapExpression(initializer);
      if (value && ts.isNewExpression(value)) {
        const root = classRootOf(value.expression);
        if (root) return root;
      }
      if (!type) return undefined;
      const candidates = (ts.isUnionTypeNode(type) ? [...type.types] : [type]).filter(
        (t) => !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) && t.kind !== ts.SyntaxKind.UndefinedKeyword
      );
      const only = candidates.length === 1 ? candidates[0] : undefined;
      return only && ts.isTypeReferenceNode(only) ? classRootOf(only.typeName) : undefined;
    };

    // Field types, from annotations, initializers, constructor parameters and assignments
    const fieldTypes = new Map<ts.ClassLikeDeclaration, Map<string, SymbolRoot>>();
    const fieldsOf = (cls: ts.ClassLikeDeclaration): Map<string, SymbolRoot> => {
      let fields = fieldTypes.get(cls);
      if (fields) return fields;
      fieldTypes.set(cls, (fields = new Map()));
      for (const member of cls.members) {
        if (ts.isPropertyDeclaration(member)) {
          const root = instanceRoot(member.type, member.initializer);
          if (root) fields.set(member.name.getText(sourceFile), root);
        } else if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) {
            const root = ts.isParameterPropertyDeclaration(param, member) && instanceRoot(param.type, param.initializer);
            if (root) fields.set(param.name.getText(sourceFile), root);
          }
          for (const statement of member.body?.statements || []) {
            if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) continue;
            const { left, operatorToken, right } = statement.expression;
            if (
              operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
              !ts.isPropertyAccessExpression(left) ||
              left.expression.kind !== ts.SyntaxKind.ThisKeyword ||
              fields.has(left.name.text)
            ) continue;
            const source = ts.isIdentifier(right) ? lookup(right.text, right) : undefined;
            const root = instanceRoot(source?.type, source ? source.initializer : right);
            if (root) fields.set(left.name.text, root);
          }
        }
      }
      return fields;
    };

    /** Identify what a callee, JSX tag or function value refers to, using lexical scope. */
    const refFor = (expression: ts.Expression, mode: SymbolRef['mode'], cls: ts.ClassLikeDeclaration | null): SymbolRef | null => {
      const members: string[] = [];
      let head = unwrapExpression(expression);
      while (ts.isPropertyAccessExpression(head)) {
        members.unshift(head.name.text);
        head = unwrapExpression(head.expression);
      }

      if (ts.isNewExpression(head)) {
        const root = classRootOf(head.expression);
        return root && members.length > 0 ? { root, member: members[0], label: expression.getText(sourceFile), mode } : null;
      }

      if (head.kind === ts.SyntaxKind.ThisKeyword || head.kind === ts.SyntaxKind.SuperKeyword) {
        if (!cls || members.length === 0) return null;
        const label = ['this', ...members].join('.');
        if (members.length > 1) {
          const root = fieldsOf(cls).get(members[0]);
          return root ? { root, member: members[1], label, mode } : null;
        }
        const own = nodeToEntity.get(cls);
        const root =
          head.kind === ts.SyntaxKind.ThisKeyword
            ? own && entityRoot(own)
            : baseClasses.get(own?.id || '');
        return root ? { root, member: members[0], label, mode: mode === 'reference' ? mode : 'self' } : null;
      }

      if (!ts.isIdentifier(head)) return null;
      const declaration = lookup(head.text, head);
      if (!declaration) return null;
      const { root, entity } = declaration;
      const label =
        members.length === 0 && root?.kind === 'import' ? root.importedName : [head.text, ...members].join('.');

      if (members.length > 0 && !declaration.isModuleLevel) {
        const type = instanceRoot(declaration.type, declaration.initializer);
        if (type) return { root: type, member: members[0], label, mode };
      }
      // `list.push()` on a local says nothing about the project, but `callback()` names what it
      // calls, and module-level variables are shared symbols
      const isLocalValue = entity?.kind === 'variable' && !declaration.isModuleLevel;
      if (!root || (isLocalValue && (members.length > 0 || mode !== 'call'))) return null;
      return { root, member: members[0], label, mode };
    };

    const baseClasses: FileAnalysisOutput['baseClasses'] = new Map();
    for (const { classId, expression } of baseClassNodes) {
      const root = classRootOf(expression);
      if (root) baseClasses.set(classId, root);
    }
    for (const { exported, expression } of defaultInstances) {
      exported.instanceOf = classRootOf(expression.expression);
    }

    const moduleScope: FileAnalysisOutput['moduleScope'] = new Map();
    const instanceTypes: FileAnalysisOutput['instanceTypes'] = new Map();
    for (const [name, declaration] of scopes.get(sourceFile) || []) {
      if (declaration.root) moduleScope.set(name, declaration.root);
      if (declaration.entity?.kind === 'variable') {
        const type = instanceRoot(declaration.type, declaration.initializer);
        if (type) instanceTypes.set(declaration.entity.id, type);
      }
    }

    const linkedReferences = new Set<string>();

    /** Record a relationship whose target SymbolResolver fills in. */
    const addRef = (
      caller: TraceEntity,
      kind: TraceRelationship['kind'],
      ref: SymbolRef,
      node: ts.Node,
      notes: string
    ) => {
      const location = getLocation(node);
      const target =
        ref.root.kind === 'import' ? `import:${ref.root.sourceModule}:${ref.label}` : `${ref.root.entityId}:${ref.label}`;
      const rel: TraceRelationship = {
        id: `${caller.id}->${kind}->${target}#${location.startLine}:${location.startColumn}`,
        sourceId: caller.id,
        targetId:
          ref.root.kind === 'import' ? `__import__:${ref.root.sourceModule}:${ref.label}` : ref.root.entityId,
        kind,
        confidence: 'statically_resolved',
        location,
        evidenceSnippet: getSnippet(node, 3),
        notes,
      };
      symbolRefs.set(rel, ref);
      relationships.push(rel);
    };

    const addFunctionReference = (caller: TraceEntity, value: ts.Expression) => {
      const expression = unwrapExpression(value);
      if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression)) return;
      const ref = refFor(expression, 'reference', currentClass);
      if (!ref) return;
      // One edge per caller and function is enough to show the dependency
      const key = `${caller.id}\0${JSON.stringify(ref.root)}\0${ref.member}`;
      if (linkedReferences.has(key)) return;
      linkedReferences.add(key);
      addRef(caller, 'references', ref, expression, `Passes ${ref.label} as a value`);
    };

    // Pass 2: Detect Calls, DB operations, Environment variables using O(1) scope tracking
    const scopeStack: TraceEntity[] = [fileEntity];
    let currentClass: ts.ClassLikeDeclaration | null = null;

    const visitCallsAndReferences = (node: ts.Node) => {
      if (node.kind < ts.SyntaxKind.FirstNode) return;

      let pushedScope = false;
      const prevClass = currentClass;

      const entityForNode = nodeToEntity.get(node);
      if (entityForNode) {
        // Constructors and property initializers belong to the class itself
        scopeStack.push(entityForNode);
        pushedScope = true;
      }
      if (ts.isClassLike(node)) currentClass = node;

      const caller = scopeStack[scopeStack.length - 1] || fileEntity;

      if (ts.isCallExpression(node)) {
        const expr = unwrapExpression(node.expression);
        const callLoc = getLocation(node);
        const isRouteRegistration = entityForNode?.kind === 'route';

        const dbQuery = detectDbOperation(node);
        if (dbQuery) {
          entities.push(dbQuery);
          relationships.push({
            id: `${caller.id}->calls->${dbQuery.id}#${dbQuery.location.startLine}:${dbQuery.location.startColumn}`,
            sourceId: caller.id,
            targetId: dbQuery.id,
            kind: 'calls',
            confidence: 'statically_resolved',
            location: dbQuery.location,
            evidenceSnippet: getSnippet(node, 3),
            notes: `Database operation: ${dbQuery.name}`,
          });
        }

        if (isRouteRegistration) {
          // Link route handlers passed as arguments to router methods
          for (const arg of node.arguments.slice(1)) {
            // 'call', not 'reference': a mounted router is an object, not a function
            const ref = refFor(arg, 'call', currentClass);
            if (ref) addRef(caller, 'routes_to', ref, arg, `Route ${caller.name} executes handler ${ref.label}`);
          }
        } else {
          for (const arg of node.arguments) addFunctionReference(caller, arg);

          const ref = refFor(expr, 'call', currentClass);
          if (ref) {
            addRef(caller, 'calls', ref, node, `Call to ${ref.label}`);
          } else if (ts.isIdentifier(expr)) {
            if (!['setTimeout', 'setInterval', 'require', 'parseInt', 'parseFloat', 'String', 'Number', 'Boolean', 'Promise', 'Array', 'Object', 'Error'].includes(expr.text)) {
              unresolvedCalls.push({
                name: expr.text,
                location: callLoc,
                reason: `Function '${expr.text}' is neither locally declared nor imported statically in this module.`,
              });
            }
          } else if (ts.isPropertyAccessExpression(expr) && !dbQuery) {
            const methodName = expr.name.text;
            const owner = unwrapExpression(expr.expression);
            const objName = owner.getText(sourceFile);
            const isGlobal = ts.isIdentifier(owner) && GLOBAL_OBJECTS.has(owner.text) && !lookup(owner.text, owner);
            const isOwnMember = owner.kind === ts.SyntaxKind.ThisKeyword || owner.kind === ts.SyntaxKind.SuperKeyword;

            if (!isGlobal && !isOwnMember && !['log', 'error', 'warn', 'info', 'map', 'filter', 'forEach', 'reduce', 'push', 'slice', 'join', 'split', 'trim', 'then', 'catch', 'json', 'status', 'send'].includes(methodName)) {
              relationships.push({
                id: `${caller.id}->calls->inferred:${objName}.${methodName}#${callLoc.startLine}:${callLoc.startColumn}`,
                sourceId: caller.id,
                targetId: `__inferred__:${objName}.${methodName}`,
                kind: 'calls',
                confidence: 'inferred',
                location: callLoc,
                evidenceSnippet: getSnippet(node, 3),
                notes: `Inferred method call ${objName}.${methodName}`,
              });
            }
          }
        }

        // Dynamic or computed call e.g. handlers[action]()
        if (ts.isElementAccessExpression(expr)) {
          unresolvedCalls.push({
            name: expr.getText(sourceFile),
            location: callLoc,
            reason: `Dynamic computed property call: ${expr.getText(sourceFile)}. Statically indeterminate dispatch.`,
          });
          warnings.push({
            filePath,
            line: callLoc.startLine,
            message: `Dynamic dispatch cannot be statically resolved: ${expr.getText(sourceFile)}`,
            severity: 'info',
            construct: 'computed_call',
          });
        }
      }

      // new Service(...)
      if (ts.isNewExpression(node)) {
        const ref = refFor(node.expression, 'call', currentClass);
        if (ref) addRef(caller, 'calls', ref, node, `Instantiates ${ref.label}`);
        for (const arg of node.arguments || []) addFunctionReference(caller, arg);
      }

      // <Component /> and <Namespace.Component />
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const isIntrinsic = ts.isIdentifier(tag) && /^[a-z]/.test(tag.text);
        const ref = isIntrinsic || ts.isJsxNamespacedName(tag) ? null : refFor(tag, 'jsx', currentClass);
        if (ref) addRef(caller, 'calls', ref, node, `Renders <${tag.getText(sourceFile)}>`);
      }

      // Functions handed over as values: onClick={save}, { onSave: save }, [save]
      if (ts.isJsxExpression(node) && node.expression) {
        addFunctionReference(caller, node.expression);
      } else if (ts.isPropertyAssignment(node)) {
        addFunctionReference(caller, node.initializer);
      } else if (ts.isShorthandPropertyAssignment(node)) {
        addFunctionReference(caller, node.name);
      } else if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) addFunctionReference(caller, element);
      }

      // class A extends B
      if (ts.isClassDeclaration(node) && entityForNode) {
        const base = node.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
        const ref = base && refFor(base.expression, 'reference', null);
        if (ref) addRef(entityForNode, 'inherits', ref, base, `Extends ${ref.label}`);
      }

      // Detect environment variables: process.env.XYZ
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression)) {
          const obj = node.expression.expression.getText(sourceFile);
          const prop = node.expression.name.text;
          if (obj === 'process' && prop === 'env') {
            const envVarName = node.name.text;
            const envLoc = getLocation(node);
            const envEntityId = `${filePath}#variable#process.env.${envVarName}#${envLoc.startLine}`;

            const envEntity: TraceEntity = {
              id: envEntityId,
              name: `process.env.${envVarName}`,
              kind: 'variable',
              filePath,
              location: envLoc,
              isExported: false,
              metadata: { envVarName },
            };
            entities.push(envEntity);

            relationships.push({
              id: `${caller.id}->reads_from->${envEntity.id}#${envLoc.startLine}:${envLoc.startColumn}`,
              sourceId: caller.id,
              targetId: envEntity.id,
              kind: 'reads_from',
              confidence: 'statically_resolved',
              location: envLoc,
              notes: `Reads environment variable ${envVarName}`,
            });
          }
        }
      }

      ts.forEachChild(node, visitCallsAndReferences);

      if (pushedScope) {
        scopeStack.pop();
      }
      currentClass = prevClass;
    };

    visitCallsAndReferences(sourceFile);

    return {
      fileEntity,
      entities,
      relationships,
      imports,
      exports,
      warnings,
      unresolvedCalls,
      moduleScope,
      instanceTypes,
      baseClasses,
      classMembers,
      symbolRefs,
    };
  }

  private getScriptKind(filePath: string): ts.ScriptKind {
    const ext = filePath.toLowerCase();
    if (ext.endsWith('.tsx')) return ts.ScriptKind.TSX;
    if (ext.endsWith('.ts')) return ts.ScriptKind.TS;
    if (ext.endsWith('.jsx')) return ts.ScriptKind.JSX;
    if (ext.endsWith('.js') || ext.endsWith('.mjs') || ext.endsWith('.cjs')) return ts.ScriptKind.JS;
    return ts.ScriptKind.Unknown;
  }
}

/** Strip syntax that does not change which value an expression refers to. */
function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** The function inside memo(...), forwardRef(...) or useCallback(...), or the expression unchanged. */
function unwrapWrappedFunction(expression: ts.Expression): ts.Expression {
  const call = unwrapExpression(expression);
  if (!ts.isCallExpression(call) || call.arguments.length === 0) return expression;
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
  if (!ts.isIdentifier(callee) || !['memo', 'forwardRef', 'useCallback'].includes(callee.text)) return expression;
  const inner = unwrapWrappedFunction(call.arguments[0]);
  return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner) ? inner : expression;
}

/** Nearest node that introduces a scope for a declaration. */
function enclosingScope(declaration: ts.Node): ts.Node {
  const isVar =
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    !(declaration.parent.flags & ts.NodeFlags.BlockScoped);
  let node = declaration.parent;
  while (!ts.isSourceFile(node)) {
    if (ts.isFunctionLike(node) || ts.isModuleBlock(node)) return node;
    if (
      !isVar &&
      (ts.isBlock(node) ||
        ts.isCaseBlock(node) ||
        ts.isCatchClause(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node))
    ) {
      return node;
    }
    node = node.parent;
  }
  return node;
}

function bindingNames(pattern: ts.BindingPattern): string[] {
  return pattern.elements.flatMap((element) => {
    if (ts.isOmittedExpression(element)) return [];
    return ts.isIdentifier(element.name) ? [element.name.text] : bindingNames(element.name);
  });
}

function hasExportModifier(node: ts.Node): boolean {
  if (ts.canHaveModifiers(node)) {
    const modifiers = ts.getModifiers(node);
    return !!(modifiers && modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  }
  return false;
}

function hasDefaultModifier(node: ts.Node): boolean {
  if (ts.canHaveModifiers(node)) {
    const modifiers = ts.getModifiers(node);
    return !!(modifiers && modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
  }
  return false;
}
