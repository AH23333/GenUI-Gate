import type { IRNode } from '@genui/ir';
import type { Catalog } from './schema';
import type { TraceEntry } from './types';

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
}

export function checkWhitelist(root: IRNode, catalog: Catalog): TraceEntry[] {
  const violations: TraceEntry[] = [];
  const onPath = new Set<IRNode>();
  const stack: Frame[] = [{ kind: 'enter', node: root, path: '<root>' }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node);
      continue;
    }
    const { node, path } = frame;
    if (onPath.has(node)) {
      violations.push({
        ruleId: 'limits.tree-cycle',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `slot cycle detected at ${path}; recursive IR is not allowed`,
      });
      continue;
    }
    onPath.add(node);
    stack.push({ kind: 'exit', node, path });
    if (!Object.hasOwn(catalog, node.type)) {
      violations.push({
        ruleId: 'whitelist.unknown-component',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `component type "${node.type}" is not in the catalog whitelist`,
      });
    }

    for (const slotName of Object.keys(node.slots)) {
      const children = node.slots[slotName]!;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ kind: 'enter', node: children[i]!, path: `${path}/slots.${slotName}[${i}]` });
      }
    }
  }

  return violations;
}
