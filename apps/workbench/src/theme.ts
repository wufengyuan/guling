// Visual direction: a clinical record — warm paper, ink green, one cinnabar accent for what needs a human.
import type { ThemeConfig } from 'antd';

export const INK = '#173f3a';
export const CINNABAR = '#b5401f';
export const PAPER = '#f5f2ea';

export const theme: ThemeConfig = {
  token: {
    colorPrimary: INK,
    colorLink: INK,
    colorError: CINNABAR,
    colorBgLayout: PAPER,
    colorText: '#1d2421',
    colorTextSecondary: '#5d6662',
    colorBorderSecondary: '#e3ddcf',
    borderRadius: 4,
    fontFamily: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    fontSize: 14,
  },
  components: {
    Layout: { headerBg: INK, siderBg: '#efebe0', bodyBg: PAPER },
    Menu: { itemBg: 'transparent', itemSelectedBg: '#e2dccb', itemSelectedColor: INK },
  },
};
