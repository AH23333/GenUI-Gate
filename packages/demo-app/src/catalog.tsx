import type { ReactElement } from 'react';
import type { CatalogComponentProps, ComponentCatalog } from '@genui/gate-react';

function Column({ node, children }: CatalogComponentProps): ReactElement {
  return (
    <div data-ir-id={readNodeId(node)} className="demo-column">
      {children}
    </div>
  );
}

function Row({ node, children }: CatalogComponentProps): ReactElement {
  return (
    <div data-ir-id={readNodeId(node)} className="demo-row">
      {children}
    </div>
  );
}

function Card({ node, children }: CatalogComponentProps): ReactElement {
  return (
    <div data-ir-id={readNodeId(node)} className="demo-card">
      {children}
    </div>
  );
}

function readOwnData(record: unknown, key: string): unknown {
  if (record === null || typeof record !== 'object') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function readNodeId(node: unknown): string | undefined {
  const raw = readOwnData(node, 'id');
  return typeof raw === 'string' ? raw : undefined;
}
function Text({ node }: CatalogComponentProps): ReactElement {
  const raw = readOwnData(readOwnData(node, 'props'), 'text');
  const text = typeof raw === 'string' ? raw : '';
  return (
    <span data-ir-id={readNodeId(node)} className="demo-text">
      {text}
    </span>
  );
}

/** demo 渲染目录：basic catalog 的 Column / Row / Card / Text 映射为简单样式元素 */
export const demoCatalog: ComponentCatalog = {
  Column,
  Row,
  Card,
  Text,
};
