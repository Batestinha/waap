import { formAnswerRows, type NativeContent } from '../../../../../whatsappControls/nativeContent';

export function NativeContentView({ content }: { content: NativeContent }) {
  if (content.kind === 'form-offer') return <div><strong>{content.prompt.title}</strong><p>{content.prompt.body}</p>
    {content.prompt.fields.map(f=><div key={f.id}>{f.label}<ul>{f.choices.map(c=><li key={c.id}>{c.title}</li>)}</ul></div>)}</div>;
  if (content.kind === 'form-response')
    return (
      <dl>
        {formAnswerRows(content).map(({label:field,value}) => (
          <div key={field}>
            <dt>{field}</dt>
            <dd>{value}</dd>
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
