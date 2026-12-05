import type { NativeContent } from '../../../../../whatsappControls/nativeContent';

export function NativeContentView({ content }: { content: NativeContent }) {
  if (content.kind === 'form-response')
    return (
      <dl>
        {Object.entries(content.answers).map(([field, value]) => (
          <div key={field}>
            <dt>{field}</dt>
            <dd>{Array.isArray(value) ? value.join(', ') : String(value ?? '')}</dd>
          </div>
        ))}
      </dl>
    );
  return (
    <>
      {content.tables.map((rows, index) => (
        <table className="native-reply-table" key={index}>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {row.cells.map((cell, j) =>
                  row.is_header ? (
                    <th scope="col" key={j}>
                      {cell}
                    </th>
                  ) : (
                    <td key={j}>{cell}</td>
                  )
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}
