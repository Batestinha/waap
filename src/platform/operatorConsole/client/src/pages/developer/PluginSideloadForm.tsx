import { Field } from "#ui";
import { useFeedback } from "#ui";
import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, Button, Card, Form, Input, ComboBox, Space } from '#ui';
import { api, errorMessage } from '../../api/client';

export function PluginSideloadForm(props: { apiPath: string; onInstalled: () => void }): ReactElement {
  const { toast } = useFeedback();
  const [submitting, setSubmitting] = useState(false);
  return (
    <Card title="Plugin Sideload">
      <Space direction="vertical" size="large" className="full-width">
        <Alert tone="warning" withIcon title="Sideloading installs a plugin from an explicit source and is reserved for developer workflows." />
        <Form
          layout="vertical"
          defaultValues={{ sourceKind: 'directory', trustLevel: 'UNSAFE' }}
          onValidSubmit={async (values) => {
            setSubmitting(true);
            try {
              await api(props.apiPath, { method: 'POST', bodyJson: values });
              toast.success('Plugin sideload completed.');
              props.onInstalled();
            } catch (error) {
              toast.error(errorMessage(error));
            } finally {
              setSubmitting(false);
            }
          }}
        >
          <Field name="sourceKind" label="Source kind" rules={[{ required: true }]}>
            <ComboBox options={[
              { value: 'directory', label: 'Directory' },
              { value: 'archive', label: 'Archive' },
              { value: 'npm', label: 'npm' },
              { value: 'git', label: 'Git' }
            ]} />
          </Field>
          <Field name="sourceUri" label="Source URI" rules={[{ required: true }]}>
            <Input />
          </Field>
          <Field name="trustLevel" label="Trust level" rules={[{ required: true }]}>
            <ComboBox options={[
              { value: 'VERIFIED', label: 'Verified' },
              { value: 'LOCAL_DEV', label: 'Local development' },
              { value: 'UNSAFE', label: 'Unsafe' }
            ]} />
          </Field>
          <Button variant="primary" destructive type="submit" busy={submitting}>Install source</Button>
        </Form>
      </Space>
    </Card>
  );
}
