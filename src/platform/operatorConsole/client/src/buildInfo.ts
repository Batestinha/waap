declare const __OPERATOR_CONSOLE_BUILD_ID__: string | undefined;

export const OPERATOR_CONSOLE_FRONTEND_BUILD_ID = typeof __OPERATOR_CONSOLE_BUILD_ID__ === 'string'
  ? __OPERATOR_CONSOLE_BUILD_ID__.trim()
  : '';
