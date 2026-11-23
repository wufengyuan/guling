// Visual direction (spec 042 2026-11-23, DSH reference screenshots): a neutral, clean workbench — white main column, a
// light grey-blue sidebar, light borders, generous whitespace, one blue accent for active tabs and links. Red stays for
// what needs a human (to-dos, break-glass).
import type { ThemeConfig } from 'antd';

export const ACCENT = '#2f6fed';
export const SIDEBAR = '#eef1f6';

export const theme: ThemeConfig = {
  token: {
    colorPrimary: ACCENT,
    colorLink: ACCENT,
    colorError: '#d4380d',
    colorBgLayout: '#ffffff',
    colorText: '#1f2328',
    colorTextSecondary: '#6b7280',
    colorBorderSecondary: '#eceef2',
    borderRadius: 8,
    fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    fontSize: 14,
  },
  components: {
    Layout: { headerBg: '#ffffff', siderBg: '#ffffff', bodyBg: '#ffffff' },
    Menu: { itemBg: 'transparent', itemSelectedBg: '#e4e9f2', itemSelectedColor: '#1f2328' },
    Tabs: { itemSelectedColor: ACCENT, inkBarColor: ACCENT, itemColor: '#6b7280' },
  },
};
