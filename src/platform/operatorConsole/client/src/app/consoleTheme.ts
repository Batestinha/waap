import { theme, type ThemeConfig } from 'antd';

/**
 * The console's antd theme: the palette of styles.css (--m-*). The app and its screenshot fixtures both use it, so
 * nothing falls back to antd's default blue (primary buttons, links, active segments, focus rings).
 */
export const consoleTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#58c59d',
    colorLink: '#58c59d',
    colorInfo: '#74a9ff',
    colorWarning: '#e3b341',
    colorError: '#ff7070',
    colorSuccess: '#58c59d',
    colorBgBase: '#0d1512',
    colorBgContainer: '#16231e',
    colorTextSecondary: '#b5c9bf',
    colorTextTertiary: '#a6beb2',
    colorTextPlaceholder: '#9bb3a6',
    colorBorder: '#30493f',
    borderRadius: 10,
    fontSize: 14
  },
  components: {
    Button: { primaryColor: '#0d1512' },
    Menu: { darkItemSelectedBg: '#203e32', darkItemSelectedColor: '#8be0bc' },
    Layout: { bodyBg: '#101b17', headerBg: '#16231e', siderBg: '#101b17' },
    Card: { borderRadiusLG: 8 }
  }
};
