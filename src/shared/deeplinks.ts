import { findBank, VIETQR_BANKS } from './banks';

export interface BankAppDeeplinkSpec {
  appId: string;
  appName: string;
  bankName: string;
  bankCode: string;
  iosScheme: string | null;
  androidIntentHost: string;
  androidScheme: string;
  androidPackage: string;
  autofill: boolean;
  logo?: string;
}

export const BANK_APP_DEEPLINKS: readonly BankAppDeeplinkSpec[] = [
  {
    appId: 'mb',
    appName: 'MB Bank',
    bankName: 'Ngân hàng TMCP Quân đội',
    bankCode: 'MB',
    iosScheme: 'mbbank://',
    androidIntentHost: '',
    androidScheme: 'mbbank',
    androidPackage: 'com.mbmobile',
    autofill: true,
  },
  {
    appId: 'vcb',
    appName: 'VCB Digibank',
    bankName: 'Ngân hàng TMCP Ngoại Thương Việt Nam',
    bankCode: 'VCB',
    iosScheme: 'vietcombankmobile://',
    androidIntentHost: '',
    androidScheme: 'vietcombankmobile',
    androidPackage: 'com.VCB',
    autofill: false,
  },
  {
    appId: 'tcb',
    appName: 'Techcombank Mobile',
    bankName: 'Ngân hàng TMCP Kỹ thương Việt Nam',
    bankCode: 'TCB',
    iosScheme: 'tcb://',
    androidIntentHost: 'applink',
    androidScheme: 'tcb',
    androidPackage: 'vn.com.techcombank.bb.app',
    autofill: false,
  },
  {
    appId: 'bidv',
    appName: 'BIDV SmartBanking',
    bankName: 'Ngân hàng TMCP Đầu tư và Phát triển Việt Nam',
    bankCode: 'BIDV',
    iosScheme: 'bidv.smartbanking.partner://',
    androidIntentHost: 'payment',
    androidScheme: 'bidv.smartbanking.partner',
    androidPackage: 'com.vnpay.bidv',
    autofill: true,
  },
  {
    appId: 'tpb',
    appName: 'TPBank Mobile',
    bankName: 'Ngân hàng TMCP Tiên Phong',
    bankCode: 'TPB',
    iosScheme: 'hydro://',
    androidIntentHost: 'onboarding',
    androidScheme: 'hydro',
    androidPackage: 'com.tpb.mb.gprsandroid',
    autofill: false,
  },
  {
    appId: 'icb',
    appName: 'VietinBank iPay',
    bankName: 'Ngân hàng TMCP Công thương Việt Nam',
    bankCode: 'ICB',
    iosScheme: 'vietinbankipay://',
    androidIntentHost: '',
    androidScheme: 'vietinbankipay',
    androidPackage: 'com.vietinbank.ipay',
    autofill: true,
  },
  {
    appId: 'vpb',
    appName: 'VPBank NEO',
    bankName: 'Ngân hàng TMCP Việt Nam Thịnh Vượng',
    bankCode: 'VPB',
    iosScheme: 'vpbankneo://',
    androidIntentHost: '',
    androidScheme: 'vpbankneo',
    androidPackage: 'com.vnpay.vpbankonline',
    autofill: false,
  },
  {
    appId: 'acb',
    appName: 'ACB ONE',
    bankName: 'Ngân hàng TMCP Á Châu',
    bankCode: 'ACB',
    iosScheme: 'acbone://',
    androidIntentHost: '',
    androidScheme: 'acbone',
    androidPackage: 'mobile.acb.com.vn',
    autofill: true,
  },
  {
    appId: 'vba',
    appName: 'Agribank Plus',
    bankName: 'Ngân hàng NN & PTNT Việt Nam',
    bankCode: 'VBA',
    iosScheme: 'agribankmobile://',
    androidIntentHost: '',
    androidScheme: 'agribankmobile',
    androidPackage: 'com.vnpay.Agribank3g',
    autofill: false,
  },
  {
    appId: 'vib-2',
    appName: 'MyVIB',
    bankName: 'Ngân hàng TMCP Quốc tế Việt Nam',
    bankCode: 'VIB',
    iosScheme: 'myvib2://',
    androidIntentHost: 'myvib2.com.vn/data',
    androidScheme: 'myvib2',
    androidPackage: 'com.vib.myvib2',
    autofill: false,
  },
  {
    appId: 'ocb',
    appName: 'OCB OMNI',
    bankName: 'Ngân hàng TMCP Phương Đông',
    bankCode: 'OCB',
    iosScheme: 'newomni-app://',
    androidIntentHost: '',
    androidScheme: 'newomni-app',
    androidPackage: 'vn.com.ocb.awe',
    autofill: true,
  },
  {
    appId: 'vib',
    appName: 'MyVIB (Android cũ)',
    bankName: 'Ngân hàng TMCP Quốc tế Việt Nam',
    bankCode: 'VIB',
    iosScheme: 'myvib2://',
    androidIntentHost: 'vib.com.vn/data',
    androidScheme: 'myvib',
    androidPackage: 'com.vib.myvib2',
    autofill: false,
  },
  {
    appId: 'shb',
    appName: 'SHB SAHA',
    bankName: 'Ngân hàng TMCP Sài Gòn - Hà Nội',
    bankCode: 'SHB',
    iosScheme: 'shbmobile://',
    androidIntentHost: '',
    androidScheme: 'shbmobile',
    androidPackage: 'vn.shb.saha.mbanking',
    autofill: false,
  },
  {
    appId: 'lpb',
    appName: 'LPBank',
    bankName: 'Ngân hàng TMCP Lộc Phát Việt Nam',
    bankCode: 'LPB',
    iosScheme: 'lv24h://',
    androidIntentHost: '',
    androidScheme: 'lv24h',
    androidPackage: 'vn.com.lpb.lienviet24h',
    autofill: false,
  },
  {
    appId: 'seab',
    appName: 'SeAMobile',
    bankName: 'Ngân hàng TMCP Đông Nam Á',
    bankCode: 'SEAB',
    iosScheme: 'seamobile://',
    androidIntentHost: 'app',
    androidScheme: 'seamobile',
    androidPackage: 'vn.com.seabank.mb1',
    autofill: false,
  },
  {
    appId: 'scb',
    appName: 'SCB Mobile Banking',
    bankName: 'Ngân hàng TMCP Sài Gòn',
    bankCode: 'SCB',
    iosScheme: 'scbmobilebanking://',
    androidIntentHost: '',
    androidScheme: 'scbmobilebanking',
    androidPackage: 'com.vnpay.SCB',
    autofill: false,
  },
  {
    appId: 'cake',
    appName: 'CAKE by VPBank',
    bankName: 'Ngân hàng số CAKE by VPBank',
    bankCode: 'CAKE',
    iosScheme: 'cake.vn://',
    androidIntentHost: '',
    androidScheme: 'cake.vn',
    androidPackage: 'xyz.be.cake',
    autofill: false,
  },
  {
    appId: 'hdb',
    appName: 'HDBank',
    bankName: 'Ngân hàng TMCP Phát triển TP.HCM',
    bankCode: 'HDB',
    iosScheme: 'hdbankmobile://',
    androidIntentHost: '',
    androidScheme: 'hdbankmobile',
    androidPackage: 'com.vnpay.hdbank',
    autofill: false,
  },
  {
    appId: 'timo',
    appName: 'Timo by BVBank',
    bankName: 'Ngân hàng số Timo by BVBank',
    bankCode: 'TIMO',
    iosScheme: 'plus://',
    androidIntentHost: '',
    androidScheme: 'plus',
    androidPackage: 'io.lifestyle.plus',
    autofill: false,
  },
  {
    appId: 'shbvn',
    appName: 'Shinhan SOL Vietnam',
    bankName: 'Ngân hàng TNHH MTV Shinhan Việt Nam',
    bankCode: 'SHBVN',
    iosScheme: 'shinhanglbvnbank://',
    androidIntentHost: '',
    androidScheme: 'shinhanglbvnbank',
    androidPackage: 'com.shinhan.global.vn.bank',
    autofill: false,
  },
  {
    appId: 'nab',
    appName: 'Nam A Bank Open Banking',
    bankName: 'Ngân hàng TMCP Nam Á',
    bankCode: 'NAB',
    iosScheme: null,
    androidIntentHost: 'nab/softotp',
    androidScheme: 'deeplinkapp',
    androidPackage: 'ops.namabank.com.vn',
    autofill: false,
  },
  {
    appId: 'abb',
    appName: 'ABBank',
    bankName: 'Ngân hàng TMCP An Bình',
    bankCode: 'ABB',
    iosScheme: 'abbankmobile://',
    androidIntentHost: '',
    androidScheme: 'abbankmobile',
    androidPackage: 'vn.abbank.retail',
    autofill: false,
  },
  {
    appId: 'eib',
    appName: 'Eximbank EDigi',
    bankName: 'Ngân hàng TMCP Xuất Nhập khẩu Việt Nam',
    bankCode: 'EIB',
    iosScheme: 'eximbankmobile://',
    androidIntentHost: '',
    androidScheme: 'eximbankmobile',
    androidPackage: 'com.vnpay.EximBankOmni',
    autofill: false,
  },
  {
    appId: 'coopbank',
    appName: 'Co-opBank Mobile Banking',
    bankName: 'Ngân hàng Hợp tác xã Việt Nam',
    bankCode: 'COOPBANK',
    iosScheme: 'coopbankmobile://',
    androidIntentHost: '',
    androidScheme: 'coopbankmobile',
    androidPackage: 'com.vnpay.coopbank',
    autofill: false,
  },
  {
    appId: 'pvcb',
    appName: 'PVConnect',
    bankName: 'Ngân hàng TMCP Đại Chúng Việt Nam',
    bankCode: 'PVCB',
    iosScheme: 'pvcombankapp://',
    androidIntentHost: '',
    androidScheme: 'pvcombankapp',
    androidPackage: 'com.pvcombank.retail',
    autofill: false,
  },
  {
    appId: 'wvn',
    appName: 'Woori WON Vietnam',
    bankName: 'Ngân hàng TNHH MTV Woori Việt Nam',
    bankCode: 'WVN',
    iosScheme: 'wvbs://',
    androidIntentHost: '',
    androidScheme: 'wvbs',
    androidPackage: 'vn.com.woori.smart',
    autofill: false,
  },
  {
    appId: 'klb',
    appName: 'KienlongBank Plus',
    bankName: 'Ngân hàng TMCP Kiên Long',
    bankCode: 'KLB',
    iosScheme: 'kienlongbankmobilebanking://',
    androidIntentHost: 'ksbank.co',
    androidScheme: 'ksbank',
    androidPackage: 'com.sunshine.ksbank',
    autofill: false,
  },
  {
    appId: 'bvb',
    appName: 'BAOVIET Smart',
    bankName: 'Ngân hàng TMCP Bảo Việt',
    bankCode: 'BVB',
    iosScheme: 'baovietmobile://',
    androidIntentHost: '',
    androidScheme: 'baovietmobile',
    androidPackage: 'com.vnpay.bvbank',
    autofill: false,
  },
  {
    appId: 'vab',
    appName: 'Vietbank Digital Plus',
    bankName: 'Ngân hàng TMCP Việt Á',
    bankCode: 'VAB',
    iosScheme: 'vabmobilebanking://',
    androidIntentHost: '',
    androidScheme: 'vabmobilebanking',
    androidPackage: 'com.vn.vietbankomni',
    autofill: false,
  },
  {
    appId: 'ncb',
    appName: 'NCB iziMobile',
    bankName: 'Ngân hàng TMCP Quốc Dân',
    bankCode: 'NCB',
    iosScheme: 'ncbizimobile://',
    androidIntentHost: '',
    androidScheme: 'ncbizimobile',
    androidPackage: 'com.ncb.bank',
    autofill: false,
  },
  {
    appId: 'acb-biz',
    appName: 'ACB ONE Biz',
    bankName: 'Ngân hàng TMCP Á Châu',
    bankCode: 'ACB',
    iosScheme: 'abaapp://',
    androidIntentHost: '',
    androidScheme: 'abaapp',
    androidPackage: 'com.acb.acbb.prod',
    autofill: false,
  },
  {
    appId: 'oceanbank',
    appName: 'Ocean Bank Mobile Banking',
    bankName: 'Ngân hàng Thương mại TNHH MTV Đại Dương',
    bankCode: 'OCEANBANK',
    iosScheme: 'oceanbankmobilebanking://',
    androidIntentHost: '',
    androidScheme: 'oceanbankmobilebanking',
    androidPackage: 'com.aci.ocean.mobile',
    autofill: false,
  },
  {
    appId: 'pbvn',
    appName: 'PB engage VN',
    bankName: 'Ngân hàng TNHH MTV Public Việt Nam',
    bankCode: 'PBVN',
    iosScheme: 'publicbankmobile://',
    androidIntentHost: '',
    androidScheme: 'publicbankmobile',
    androidPackage: 'com.vnpay.publicbank',
    autofill: false,
  },
  {
    appId: 'sgicb',
    appName: 'SAIGONBANK Smart Banking',
    bankName: 'Ngân hàng TMCP Sài Gòn Công Thương',
    bankCode: 'SGICB',
    iosScheme: 'saigonbankmobilebanking://',
    androidIntentHost: '',
    androidScheme: 'Sgbmobile',
    androidPackage: 'com.vnpay.sgbank',
    autofill: false,
  },
  {
    appId: 'cimb',
    appName: 'OCTO by CIMB Vietnam',
    bankName: 'Ngân hàng TNHH MTV CIMB Việt Nam',
    bankCode: 'CIMB',
    iosScheme: 'cimb://',
    androidIntentHost: '',
    androidScheme: 'cimb',
    androidPackage: 'vn.cimbbank.octo',
    autofill: false,
  },
];

export const BANK_LOGO_LOOKUP = new Map<string, string>(
  VIETQR_BANKS.map((b) => [b.code.toUpperCase(), b.logo]),
);

export function getBankAppLogo(spec: BankAppDeeplinkSpec): string {
  return spec.logo || BANK_LOGO_LOOKUP.get(spec.bankCode.toUpperCase()) || `https://cdn.vietqr.io/img/${spec.bankCode}.png`;
}

export function findBankDeeplink(appId: string | null | undefined): BankAppDeeplinkSpec | undefined {
  if (!appId) return undefined;
  const clean = appId.trim().toLowerCase();
  if (!clean) return undefined;
  const direct = BANK_APP_DEEPLINKS.find((s) => s.appId === clean);
  if (direct) return direct;
  const bank = findBank(clean);
  if (bank) {
    return BANK_APP_DEEPLINKS.find((s) => s.bankCode.toUpperCase() === bank.code.toUpperCase());
  }
  return undefined;
}

export function buildAndroidIntentUri(spec: BankAppDeeplinkSpec, fallbackUrl: string): string {
  const host = spec.androidIntentHost || '';
  const fb = encodeURIComponent(fallbackUrl);
  return `intent://${host}#Intent;scheme=${spec.androidScheme};package=${spec.androidPackage};S.browser_fallback_url=${fb};end`;
}

export function buildIosLaunchUri(spec: BankAppDeeplinkSpec): string | null {
  return spec.iosScheme || null;
}

/**
 * Returns bank app deeplinks ordered with optional preferred IDs (last used bank, receiving bank) pinned first.
 */
export function getOrderedBankDeeplinks(preferredIds: Array<string | null | undefined> = []): BankAppDeeplinkSpec[] {
  const pinned: BankAppDeeplinkSpec[] = [];
  const seen = new Set<string>();
  for (const raw of preferredIds) {
    const spec = findBankDeeplink(raw);
    if (spec && !seen.has(spec.appId)) {
      pinned.push(spec);
      seen.add(spec.appId);
    }
  }
  const rest = BANK_APP_DEEPLINKS.filter((s) => !seen.has(s.appId));
  return [...pinned, ...rest];
}
