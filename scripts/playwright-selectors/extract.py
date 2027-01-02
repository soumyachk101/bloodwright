"""Prints the selector engines of Playwright's InjectedScript as a class that holds nothing else."""
import re
import sys

source = open(sys.argv[1]).read()
METHODS = [
    '_queryNth', '_queryLayoutSelector', 'querySelectorAll', '_queryEngineAll', '_createAttributeEngine',
    '_createCSSEngine', '_createTextEngine', '_createInternalHasTextEngine', '_createInternalHasNotTextEngine',
    '_createInternalLabelEngine', '_createNamedAttributeEngine', '_createTestIdEngine', '_createDescribeEngine',
    '_createControlEngine', '_createHasEngine', '_createHasNotEngine', '_createVisibleEngine',
    '_createInternalChainEngine',
]
FUNCTIONS = ['createAttributeMatcher', 'cssUnquote', 'createTextMatcher']


def find(pattern):
    match = re.search(pattern, source, re.S | re.M)
    if not match:
        sys.exit('Not found in ' + sys.argv[1] + ': ' + pattern)
    return match[0]


def replace(text, old, new):
    if old not in text:
        sys.exit('Not found in the extracted methods: ' + old)
    return text.replace(old, new)


methods = '\n'.join(find(r'^  (?:private )?' + name + r'\(.*?\n  }\n') for name in METHODS)
methods = replace(methods, '!!this.querySelector(body.parsed, root, false)', 'this.querySelectorAll(body.parsed, root).length > 0')
methods = replace(methods, 'this.createStacklessError(', 'new Error(')
engines = ''.join(re.findall(r"^    this\._engines\.set\('(?!aria-).*\n", source, re.M))
functions = '\n'.join(find(r'^function ' + name + r'\(.*?\n}\n') for name in FUNCTIONS)

print(f"""import {{ splitTestIdAttributeNames }} from '@isomorphic/locatorUtils';
import {{ parseAttributeSelector, stringifySelector }} from '@isomorphic/selectorParser';
import {{ normalizeWhiteSpace }} from '@isomorphic/stringUtils';
import {{ beginDOMCaches, endDOMCaches, isElementVisible }} from '@injected/domUtils';
import {{ kLayoutSelectorNames, layoutSelectorScore }} from '@injected/layoutSelectorUtils';
import {{ createRoleEngine }} from '@injected/roleSelectorEngine';
import {{ SelectorEvaluatorImpl, sortInDOMOrder }} from '@injected/selectorEvaluator';
import {{ elementMatchesText, elementText, getElementLabels }} from '@injected/selectorUtils';
import {{ XPathEngine }} from '@injected/xpathSelectorEngine';

class SelectorEngines {{
  private _evaluator = new SelectorEvaluatorImpl();
  private _engines = new Map<string, SelectorEngine>();

  constructor() {{
{engines}  }}

  register(name: string, engine: SelectorEngine) {{
    this._engines.set(name, engine);
  }}

  /** Applies one selector part to the matches of the parts before it. */
  queryPart(part: ParsedSelectorPart, elements: Element[], root: Node): Element[] {{
    if (part.name === 'internal:and' || part.name === 'internal:or') {{
      const other = this.querySelectorAll((part.body as NestedSelectorBody).parsed, root);
      return part.name === 'internal:and' ? other.filter(element => elements.includes(element))
        : sortInDOMOrder(new Set([...elements, ...other]));
    }}
    this._evaluator.begin();
    try {{
      return [...new Set(elements.flatMap(element => [...this._queryEngineAll(part, element)]))];
    }} finally {{
      this._evaluator.end();
    }}
  }}

{methods}}}

{functions}
export const engines = new SelectorEngines();""")
