import { useId } from 'react';
import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock';
import { render } from 'pele';

export function Mermaid({ chart }: { chart: string }) {
  const id = useId().replaceAll(':', '');

  try {
    const wide = render(chart, { idPrefix: `m${id}` });
    const narrow = render(chart, { idPrefix: `m${id}n`, maxWidth: 340 });

    if (narrow.width >= wide.width) {
      return (
        <div
          className="my-6 flex justify-center overflow-x-auto rounded-lg border border-fd-border bg-fd-card p-4"
          dangerouslySetInnerHTML={{ __html: wide.svg }}
        />
      );
    }

    return (
      <div className="my-6 rounded-lg border border-fd-border bg-fd-card p-4 @container">
        <div
          className="flex justify-center overflow-x-auto @max-[600px]:hidden"
          dangerouslySetInnerHTML={{ __html: wide.svg }}
        />
        <div
          className="flex justify-center overflow-x-auto @min-[600px]:hidden"
          dangerouslySetInnerHTML={{ __html: narrow.svg }}
        />
      </div>
    );
  } catch {
    return (
      <CodeBlock title="Mermaid">
        <Pre>{chart}</Pre>
      </CodeBlock>
    );
  }
}
