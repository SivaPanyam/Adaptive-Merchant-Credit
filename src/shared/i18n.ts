import type { LanguageCode, ReasonCodeKey } from './types.ts';

export const SUPPORTED_LANGUAGES: Array<{ code: LanguageCode; label: string; nativeLabel: string; speechLang: string }> = [
  { code: 'en', label: 'English', nativeLabel: 'English', speechLang: 'en-IN' },
  { code: 'hi', label: 'Hindi', nativeLabel: 'हिन्दी', speechLang: 'hi-IN' },
  { code: 'te', label: 'Telugu', nativeLabel: 'తెలుగు', speechLang: 'te-IN' },
];

export const BANNED_PHRASES: Record<LanguageCode, string[]> = {
  en: [
    'police',
    'arrest',
    'jail',
    'court',
    'legal action',
    'defaulter',
    'shame',
    'recover by force',
    'blacklisted',
    'seize your shop',
    'criminal',
    'threat',
  ],
  hi: [
    'पुलिस',
    'गिरफ्तार',
    'जेल',
    'कोर्ट',
    'कानूनी कार्रवाई',
    'डिफॉल्टर',
    'शर्म',
    'जबरदस्ती',
    'दुकान जब्त',
    'अपराधी',
  ],
  te: [
    'పోలీస్',
    'అరెస్ట్',
    'జైలు',
    'కోర్టు',
    'చట్టపరమైన చర్య',
    'డిఫాల్టర్',
    'అవమానం',
    'బలవంతంగా',
    'దుకాణం సీజ్',
  ],
};

export const REGULATED_OPT_OUT_CLAUSES: Record<LanguageCode, readonly string[]> = {
  en: ['you can stop these messages anytime', 'stop these messages anytime', 'stop messages anytime'],
  hi: ['आप ये संदेश कभी भी बंद कर सकते हैं', 'ये संदेश कभी भी बंद कर सकते हैं', 'संदेश कभी भी बंद कर सकते हैं', 'संदेश कभी भी बंद करें'],
  te: ['మీరు ఈ సందేశాలను ఎప్పుడైనా ఆపవచ్చు', 'ఈ సందేశాలను ఎప్పుడైనా ఆపవచ్చు', 'సందేశాలను ఎప్పుడైనా ఆపవచ్చు', 'సందేశాలు ఎప్పుడైనా ఆపవచ్చు'],
};

export const REGULATED_GRIEVANCE_MARKERS = [
  'help: ',
  'मदद: ',
  'సహాయం: ',
  '1800-120-0099',
  'grievance@suryafin-demo.in',
] as const;

export const ALLOWED_MESSAGE_TEMPLATES = [
  'stress_checkin',
  'holiday_offer',
  'holiday_confirmed',
  'repayment_reminder_soft',
  'limit_change_notice',
  'decline_with_reasons',
  'kfs_ready',
  'agent_outbound',
  'chat_reply',
] as const;

export interface ReasonCodeTranslation {
  text: string;
  improve: string;
  positive?: boolean;
}

export const REASON_CODES: Record<ReasonCodeKey, Record<LanguageCode, ReasonCodeTranslation>> = {
  high_volatility: {
    en: {
      text: 'Your daily sales change a lot from week to week.',
      improve: 'Steadier daily QR collections over the next 45 days will raise your limit.',
    },
    hi: {
      text: 'आपकी रोज़ की बिक्री हर हफ्ते काफी ऊपर-नीचे होती है।',
      improve: 'अगले 45 दिनों तक नियमित QR पेमेंट लेने से आपकी लिमिट बढ़ सकती है।',
    },
    te: {
      text: 'మీ రోజువారీ అమ్మకాలు వారానికి వారానికి ఎక్కువగా మారుతున్నాయి.',
      improve: 'వచ్చే 45 రోజులు స్థిరంగా QR చెల్లింపులు తీసుకుంటే మీ లిమిట్ పెరుగుతుంది.',
    },
  },
  low_repeat_customers: {
    en: {
      text: 'Fewer of your customers come back to pay you again.',
      improve: 'Accepting QR payments from regular returning customers builds a stronger score.',
    },
    hi: {
      text: 'आपके कम ग्राहक दोबारा भुगतान करने लौटते हैं।',
      improve: 'नियमित ग्राहकों से QR पेमेंट लेने से आपका भरोसा और लिमिट बढ़ती है।',
    },
    te: {
      text: 'మీ వద్దకు మళ్లీ వచ్చి చెల్లించే కస్టమర్లు తక్కువగా ఉన్నారు.',
      improve: 'రెగ్యులర్ కస్టమర్ల నుండి QR చెల్లింపులు తీసుకుంటే మీ స్కోర్ పెరుగుతుంది.',
    },
  },
  high_refunds: {
    en: {
      text: 'There were many refunds in the last 60 days.',
      improve: 'Keeping refunds below 4% of collections over the next 60 days improves your band.',
    },
    hi: {
      text: 'पिछले 60 दिनों में कई रिफंड हुए हैं।',
      improve: 'अगले 60 दिनों तक रिफंड 4% से कम रखने पर आपकी लिमिट बढ़ सकती है।',
    },
    te: {
      text: 'గత 60 రోజుల్లో రిఫండ్‌లు ఎక్కువగా జరిగాయి.',
      improve: 'వచ్చే 60 రోజుల్లో రిఫండ్‌లను 4% లోపు ఉంచితే మీ లిమిట్ మెరుగుపడుతుంది.',
    },
  },
  short_history: {
    en: {
      text: 'We need a little more selling history to give you a higher limit.',
      improve: 'Complete 180 days on QR settlements with at least 120 active trading days.',
    },
    hi: {
      text: 'ज़्यादा लिमिट देने के लिए हमें थोड़े और बिक्री इतिहास की ज़रूरत है।',
      improve: 'कम से कम 120 सक्रिय दिनों के साथ 180 दिनों का QR इतिहास पूरा करें।',
    },
    te: {
      text: 'ఎక్కువ లిమిట్ ఇవ్వడానికి మాకు మరికొంత అమ్మకాల చరిత్ర అవసరం.',
      improve: 'కనీసం 120 యాక్టివ్ రోజులతో 180 రోజుల QR చరిత్ర పూర్తి చేయండి.',
    },
  },
  low_active_days: {
    en: {
      text: 'Your shop took payments on fewer days than usual.',
      improve: 'Keep taking payments on most days for the next 60 days.',
    },
    hi: {
      text: 'आपकी दुकान पर सामान्य से कम दिनों में पेमेंट आए।',
      improve: 'अगले 60 दिनों तक ज़्यादातर दिनों में पेमेंट लेना जारी रखें।',
    },
    te: {
      text: 'మీ దుకాణంలో సాధారణం కంటే తక్కువ రోజులు చెల్లింపులు వచ్చాయి.',
      improve: 'వచ్చే 60 రోజుల్లో చాలా రోజులు చెల్లింపులు తీసుకోవడం కొనసాగించండి.',
    },
  },
  past_arrears: {
    en: {
      text: 'Some earlier repayments were late.',
      improve: 'Clearing current dues on time over the next 2 cycles restores your higher limit.',
    },
    hi: {
      text: 'कुछ पिछली किश्तें देर से चुकाई गई थीं।',
      improve: 'अगले 2 चक्र समय पर चुकाने से आपकी लिमिट फिर बढ़ जाएगी।',
    },
    te: {
      text: 'గతంలో కొన్ని చెల్లింపులు ఆలస్యంగా జరిగాయి.',
      improve: 'వచ్చే 2 సైకిళ్లలో సమయానికి చెల్లిస్తే మీ లిమిట్ మళ్లీ పెరుగుతుంది.',
    },
  },
  fraud_hold: {
    en: {
      text: 'We are reviewing your account and will update you.',
      improve: 'No action needed right now. Our review team will notify you once the check completes.',
    },
    hi: {
      text: 'हम आपके खाते की समीक्षा कर रहे हैं और जल्द ही आपको जानकारी देंगे।',
      improve: 'अभी किसी कार्रवाई की ज़रूरत नहीं है। जांच पूरी होने पर हम आपको सूचित करेंगे।',
    },
    te: {
      text: 'మేము మీ ఖాతాను సమీక్షిస్తున్నాము, త్వరలో మీకు తెలియజేస్తాము.',
      improve: 'ప్రస్తుతం మీరు ఏమీ చేయనవసరం లేదు. తనిఖీ పూర్తయిన తర్వాత తెలియజేస్తాము.',
    },
  },
  declining_revenue_trend: {
    en: {
      text: 'Your recent daily QR sales have declined steadily compared to your earlier baseline.',
      improve: 'Stabilize daily QR collections over the next 30–60 days before drawing new credit.',
    },
    hi: {
      text: 'आपकी हाल की रोज़ की QR बिक्री पिछले औसत की तुलना में लगातार घटी है।',
      improve: 'नया क्रेडिट लेने से पहले अगले 30–60 दिनों तक रोज़ की QR बिक्री को स्थिर रखें।',
    },
    te: {
      text: 'మీ ఇటీవలి రోజువారీ QR అమ్మకాలు మునుపటి సగటుతో పోలిస్తే క్రమంగా తగ్గాయి.',
      improve: 'కొత్త క్రెడిట్ తీసుకునే ముందు వచ్చే 30–60 రోజులు రోజువారీ QR వసూళ్లను స్థిరపరచండి.',
    },
  },
  strong_cashflow: {
    en: {
      text: 'Your daily QR collections are steady and healthy.',
      improve: 'Complete 2 draw cycles on time to unlock Tier 2 limits up to ₹1,00,000.',
      positive: true,
    },
    hi: {
      text: 'आपकी रोज़ की QR बिक्री स्थिर और मज़बूत है।',
      improve: '₹1,00,000 तक की टियर-2 लिमिट के लिए 2 चक्र समय पर पूरे करें।',
      positive: true,
    },
    te: {
      text: 'మీ రోజువారీ QR వసూళ్లు స్థిరంగా మరియు బలంగా ఉన్నాయి.',
      improve: '₹1,00,000 వరకు టైర్-2 లిమిట్ కోసం 2 సైకిళ్లను సమయానికి పూర్తి చేయండి.',
      positive: true,
    },
  },
  consistent_trading: {
    en: {
      text: 'Your shop accepts payments consistently across the week.',
      improve: 'Maintaining high active days keeps your APR in the lower band.',
      positive: true,
    },
    hi: {
      text: 'आपकी दुकान पर पूरे हफ्ते लगातार पेमेंट आते हैं।',
      improve: 'नियमित सक्रिय दिन बनाए रखने से आपकी ब्याज दर कम बैंड में रहती है।',
      positive: true,
    },
    te: {
      text: 'మీ దుకాణం వారం పొడవునా స్థిరంగా చెల్లింపులు స్వీకరిస్తుంది.',
      improve: 'ఎక్కువ యాక్టివ్ రోజులు కొనసాగిస్తే మీ వడ్డీ రేటు తక్కువ బ్యాండ్‌లో ఉంటుంది.',
      positive: true,
    },
  },
  loyal_customers: {
    en: {
      text: 'A strong share of your buyers return regularly.',
      improve: 'Returning customers help protect your credit line during slow weeks.',
      positive: true,
    },
    hi: {
      text: 'आपके कई ग्राहक बार-बार आपकी दुकान पर आते हैं।',
      improve: 'नियमित ग्राहक मंदी के दिनों में भी आपकी क्रेडिट लाइन सुरक्षित रखते हैं।',
      positive: true,
    },
    te: {
      text: 'మీ కస్టమర్లలో చాలా మంది మళ్లీ మళ్లీ మీ దగ్గరకు వస్తున్నారు.',
      improve: 'రెగ్యులర్ కస్టమర్లు తక్కువ అమ్మకాల వారాల్లో మీ క్రెడిట్ లైన్‌ను బలంగా ఉంచుతారు.',
      positive: true,
    },
  },
};

export interface MerchantUiStrings {
  appTitle: string;
  lenderSubtitle: string;
  readAloud: string;
  stopReading: string;
  consentTitle: string;
  consentBody: string;
  consentDataUse: string;
  consentContact: string;
  acceptContinue: string;
  declineReadOnly: string;
  readOnlyBanner: string;
  availableLimit: string;
  totalLimit: string;
  outstanding: string;
  todaysDeduction: string;
  getMoney: string;
  whyThisLimit: string;
  earlyRepay: string;
  repaymentTimeline: string;
  holidayOffer: string;
  helpAndVoice: string;
  statusActive: string;
  statusHoliday: string;
  statusFrozen: string;
  statusNotEligible: string;
  howLimitCalculated: string;
  baselineDaily: string;
  seasonFactor: string;
  coverDays: string;
  tierCap: string;
  whatCouldImprove: string;
  chooseAmount: string;
  expectedDailyRepayment: string;
  busyDay: string;
  averageDay: string;
  slowDay: string;
  estimatedDaysToClear: string;
  totalCostScenarios: string;
  reviewKfs: string;
  kfsTitle: string;
  scrollToEndHint: string;
  kfsScrolledDone: string;
  proceedToConsent: string;
  confirmDrawTitle: string;
  autoDeductConsentLabel: string;
  coolingOffNote: string;
  confirmDisburse: string;
  notNow: string;
  cancelCoolingOff: string;
  pausedLowSales: string;
  holidayAccept: string;
  holidayContinue: string;
  holidayTalkHuman: string;
  stopContactLabel: string;
  declareClosureTitle: string;
  upiCollectBtn: string;
  zeroPrepaymentFee: string;
  sendMessagePlaceholder: string;
  reportComplaint: string;
}

export const MERCHANT_UI: Record<LanguageCode, MerchantUiStrings> = {
  en: {
    appTitle: 'Adaptive Credit',
    lenderSubtitle: 'Credit line provided by SuryaFin NBFC Ltd.',
    readAloud: 'Listen',
    stopReading: 'Stop',
    consentTitle: 'Choose Language & Data Consent',
    consentBody:
      'We look at your daily QR settlement history to calculate a fair credit limit that adjusts to your daily sales. You can decline and still browse in read-only mode.',
    consentDataUse: 'I allow SuryaFin NBFC Ltd. to evaluate my QR settlement history for a credit offer.',
    consentContact: 'I allow helpful payment & holiday check-in messages between 8 AM and 7 PM (can stop anytime).',
    acceptContinue: 'Grant Consent & Continue',
    declineReadOnly: 'Not Now — View Read-Only',
    readOnlyBanner: 'Read-only mode: data-use consent not granted. You can review terms anytime.',
    availableLimit: 'Available to draw',
    totalLimit: 'Total limit',
    outstanding: 'Outstanding',
    todaysDeduction: "Today's deduction",
    getMoney: 'Get Money',
    whyThisLimit: 'Why this limit?',
    earlyRepay: 'Early Repay',
    repaymentTimeline: 'Repayments',
    holidayOffer: 'Pause Offer',
    helpAndVoice: 'Help & Voice',
    statusActive: 'Active',
    statusHoliday: 'Repayment Holiday',
    statusFrozen: 'Under Review',
    statusNotEligible: 'Building History',
    howLimitCalculated: 'How your limit is calculated',
    baselineDaily: 'Median daily net sales (90d)',
    seasonFactor: '30-day seasonal factor',
    coverDays: 'Band cover days',
    tierCap: 'Starter / Tier cap',
    whatCouldImprove: 'What could improve this',
    chooseAmount: 'Choose amount to draw',
    expectedDailyRepayment: 'Expected daily repayment (scales with sales)',
    busyDay: 'Busy day',
    averageDay: 'Average day',
    slowDay: 'Slow day',
    estimatedDaysToClear: 'Estimated days to clear',
    totalCostScenarios: 'Total interest cost scenarios',
    reviewKfs: 'Read Key Fact Statement',
    kfsTitle: 'Key Fact Statement (KFS)',
    scrollToEndHint: 'Scroll to the bottom of the Key Fact Statement to unlock consent',
    kfsScrolledDone: 'Key Fact Statement read in full',
    proceedToConsent: 'Continue to Consent',
    confirmDrawTitle: 'Explicit Consent & Confirm Draw',
    autoDeductConsentLabel:
      'I agree to daily adaptive repayment from my net QR settlements (capped at today’s net sales, ₹0 on zero-sales or holiday days).',
    coolingOffNote: '72-hour cooling-off period: cancel within 72 hours with zero penalty (proportionate APR interest may apply [CONFIRM]).',
    confirmDisburse: 'Confirm & Credit My Bank',
    notNow: 'Not Now',
    cancelCoolingOff: 'Cancel Draw (72h Cooling-Off)',
    pausedLowSales: 'Paused — zero or low sales',
    holidayAccept: 'Accept Pause (₹0 daily due)',
    holidayContinue: 'Continue Normal Repayments',
    holidayTalkHuman: 'Talk to a Person',
    stopContactLabel: 'Stop outreach messages immediately',
    declareClosureTitle: 'Declare Planned Shop Closure',
    upiCollectBtn: 'Repay via UPI Collect (Mock)',
    zeroPrepaymentFee: '₹0 prepayment penalty [CONFIRM] · Reduces principal directly',
    sendMessagePlaceholder: 'Ask a question about your limit, deduction, or pause...',
    reportComplaint: 'File Grievance / Complaint',
  },
  hi: {
    appTitle: 'अडैप्टिव क्रेडिट',
    lenderSubtitle: 'क्रेडिट लाइन प्रदाता: SuryaFin NBFC Ltd.',
    readAloud: 'सुनें',
    stopReading: 'रोकें',
    consentTitle: 'भाषा और डेटा सहमति चुनें',
    consentBody:
      'हम आपकी रोज़ की QR बिक्री देखकर सही क्रेडिट लिमिट तय करते हैं, जिसकी किश्त आपकी रोज़ की बिक्री के हिसाब से बदलती है। आप मना करके भी जानकारी देख सकते हैं।',
    consentDataUse: 'मैं SuryaFin NBFC Ltd. को क्रेडिट ऑफर के लिए मेरा QR सेटलमेंट इतिहास देखने की अनुमति देता/देती हूँ।',
    consentContact: 'मैं सुबह 8 से शाम 7 बजे के बीच मदद और हॉलिडे संदेश प्राप्त करने की अनुमति देता/देती हूँ।',
    acceptContinue: 'सहमति दें और आगे बढ़ें',
    declineReadOnly: 'अभी नहीं — केवल जानकारी देखें',
    readOnlyBanner: 'रीड-ओनली मोड: डेटा सहमति नहीं दी गई है। आप शर्तें देख सकते हैं।',
    availableLimit: 'उपलब्ध राशि',
    totalLimit: 'कुल लिमिट',
    outstanding: 'बकाया राशि',
    todaysDeduction: 'आज की कटौती',
    getMoney: 'पैसे निकालें',
    whyThisLimit: 'यह लिमिट क्यों?',
    earlyRepay: 'जल्दी चुकाएँ',
    repaymentTimeline: 'किश्त इतिहास',
    holidayOffer: 'हॉलिडे ऑफर',
    helpAndVoice: 'मदद व आवाज़',
    statusActive: 'सक्रिय',
    statusHoliday: 'भुगतान अवकाश (हॉलिडे)',
    statusFrozen: 'समीक्षा में',
    statusNotEligible: 'इतिहास बन रहा है',
    howLimitCalculated: 'आपकी लिमिट कैसे तय हुई',
    baselineDaily: 'औसत दैनिक बिक्री (90 दिन)',
    seasonFactor: '30-दिन मौसमी गुणांक',
    coverDays: 'बैंड कवर दिन',
    tierCap: 'टियर सीमा',
    whatCouldImprove: 'इसे कैसे बढ़ाएँ',
    chooseAmount: 'निकालने की राशि चुनें',
    expectedDailyRepayment: 'अनुमानित दैनिक भुगतान (बिक्री के अनुसार)',
    busyDay: 'तेज़ बिक्री दिन',
    averageDay: 'सामान्य दिन',
    slowDay: 'धीमा दिन',
    estimatedDaysToClear: 'चुकाने के अनुमानित दिन',
    totalCostScenarios: 'कुल ब्याज लागत अनुमान',
    reviewKfs: 'मुख्य तथ्य विवरण (KFS) पढ़ें',
    kfsTitle: 'मुख्य तथ्य विवरण (Key Fact Statement)',
    scrollToEndHint: 'आगे बढ़ने के लिए कृपया पूरा विवरण नीचे तक पढ़ें',
    kfsScrolledDone: 'मुख्य तथ्य विवरण पूरा पढ़ लिया गया',
    proceedToConsent: 'सहमति पर आगे बढ़ें',
    confirmDrawTitle: 'स्पष्ट सहमति और पुष्टि',
    autoDeductConsentLabel:
      'मैं अपने रोज़ के नेट QR सेटलमेंट से अडैप्टिव कटौती के लिए सहमत हूँ (बिक्री से ज़्यादा कभी नहीं कटेगा, बंद दिन पर ₹0)।',
    coolingOffNote: '72 घंटे का कूलिंग-ऑफ समय: आप बिना किसी शुल्क के यह निकासी रद्द कर सकते हैं।',
    confirmDisburse: 'पुष्टि करें और बैंक में लें',
    notNow: 'अभी नहीं',
    cancelCoolingOff: 'निकासी रद्द करें (72 घंटे)',
    pausedLowSales: 'रोका गया — कम या शून्य बिक्री',
    holidayAccept: 'भुगतान रोकें (₹0 दैनिक कटौती)',
    holidayContinue: 'सामान्य भुगतान जारी रखें',
    holidayTalkHuman: 'अधिकारी से बात करें',
    stopContactLabel: 'सभी आउटरीच संदेश तुरंत बंद करें',
    declareClosureTitle: 'नियोजित दुकान बंद की सूचना दें',
    upiCollectBtn: 'UPI से जल्दी चुकाएँ (मॉक)',
    zeroPrepaymentFee: '₹0 पूर्व-भुगतान शुल्क · सीधे मूलधन कम होता है',
    sendMessagePlaceholder: 'अपनी लिमिट, कटौती या भुगतान अवकाश के बारे में पूछें...',
    reportComplaint: 'शिकायत दर्ज करें',
  },
  te: {
    appTitle: 'అడాప్టివ్ క్రెడిట్',
    lenderSubtitle: 'క్రెడిట్ లైన్ అందించువారు: SuryaFin NBFC Ltd.',
    readAloud: 'వినండి',
    stopReading: 'ఆపండి',
    consentTitle: 'భాష మరియు డేటా అనుమతి',
    consentBody:
      'మీ రోజువారీ QR అమ్మకాల ఆధారంగా సరైన క్రెడిట్ లిమిట్ నిర్ణయిస్తాము. తిరిగి చెల్లింపు మీ రోజువారీ అమ్మకాలకు తగ్గట్టు మారుతుంది. మీరు నిరాకరించి కూడా వివరాలు చూడవచ్చు.',
    consentDataUse: 'క్రెడిట్ ఆఫర్ కోసం నా QR సెటిల్మెంట్ చరిత్రను పరిశీలించడానికి SuryaFin NBFC Ltd. కు అనుమతి ఇస్తున్నాను.',
    consentContact: 'ఉదయం 8 నుండి సాయంత్రం 7 మధ్య సహాయ సందేశాలకు అనుమతి ఇస్తున్నాను (ఎప్పుడైనా ఆపవచ్చు).',
    acceptContinue: 'అనుమతి ఇచ్చి కొనసాగండి',
    declineReadOnly: 'ఇప్పుడు వద్దు — వివరాలు మాత్రమే చూడండి',
    readOnlyBanner: 'రీడ్-ఓన్లీ మోడ్: డేటా అనుమతి ఇవ్వలేదు. మీరు వివరాలను చూడవచ్చు.',
    availableLimit: 'అందుబాటులో ఉన్న మొత్తం',
    totalLimit: 'మొత్తం లిమిట్',
    outstanding: 'బాకీ మొత్తం',
    todaysDeduction: 'ఈ రోజు కోత',
    getMoney: 'డబ్బు తీసుకోండి',
    whyThisLimit: 'ఈ లిమిట్ ఎందుకు?',
    earlyRepay: 'ముందుగా చెల్లించండి',
    repaymentTimeline: 'చెల్లింపులు',
    holidayOffer: 'విరామ ఆఫర్',
    helpAndVoice: 'సహాయం & వాయిస్',
    statusActive: 'యాక్టివ్',
    statusHoliday: 'చెల్లింపు విరామం (హాలిడే)',
    statusFrozen: 'సమీక్షలో ఉంది',
    statusNotEligible: 'చరిత్ర నిర్మాణం',
    howLimitCalculated: 'మీ లిమిట్ ఎలా లెక్కించబడింది',
    baselineDaily: 'సగటు రోజువారీ అమ్మకాలు (90రో)',
    seasonFactor: '30-రోజుల సీజనల్ ఫ్యాక్టర్',
    coverDays: 'బ్యాండ్ కవర్ రోజులు',
    tierCap: 'టైర్ పరిమితి',
    whatCouldImprove: 'దీన్ని ఎలా మెరుగుపరచవచ్చు',
    chooseAmount: 'తీసుకోవాల్సిన మొత్తం ఎంచుకోండి',
    expectedDailyRepayment: 'అంచనా రోజువారీ చెల్లింపు (అమ్మకాల ప్రకారం)',
    busyDay: 'ఎక్కువ అమ్మకాల రోజు',
    averageDay: 'సాధారణ రోజు',
    slowDay: 'తక్కువ అమ్మకాల రోజు',
    estimatedDaysToClear: 'తీర్చడానికి అంచనా రోజులు',
    totalCostScenarios: 'మొత్తం వడ్డీ ఖర్చు అంచనా',
    reviewKfs: 'ముఖ్య వాస్తవ ప్రకటన (KFS) చదవండి',
    kfsTitle: 'ముఖ్య వాస్తవ ప్రకటన (Key Fact Statement)',
    scrollToEndHint: 'కొనసాగడానికి దయచేసి KFS చివరి వరకు స్క్రోల్ చేయండి',
    kfsScrolledDone: 'KFS పూర్తిగా చదవబడింది',
    proceedToConsent: 'అనుమతికి కొనసాగండి',
    confirmDrawTitle: 'స్పష్టమైన అనుమతి & నిర్ధారణ',
    autoDeductConsentLabel:
      'నా రోజువారీ నెట్ QR సెటిల్మెంట్ నుండి అడాప్టివ్ చెల్లింపుకు అంగీకరిస్తున్నాను (రోజు అమ్మకాల కంటే ఎక్కువ కట్ కాదు, హాలిడేలో ₹0).',
    coolingOffNote: '72 గంటల కూలింగ్-ఆఫ్ సమయం: ఎటువంటి జరిమానా లేకుండా రద్దు చేసుకోవచ్చు.',
    confirmDisburse: 'నిర్ధారించి బ్యాంకులో జమ చేయండి',
    notNow: 'ఇప్పుడు వద్దు',
    cancelCoolingOff: 'రద్దు చేయండి (72గం కూలింగ్-ఆఫ్)',
    pausedLowSales: 'నిలిపివేయబడింది — తక్కువ అమ్మకాలు',
    holidayAccept: 'విరామం అంగీకరించండి (₹0 రోజువారీ కోత)',
    holidayContinue: 'సాధారణ చెల్లింపు కొనసాగించండి',
    holidayTalkHuman: 'అధికారితో మాట్లాడండి',
    stopContactLabel: 'అన్ని సందేశాలను వెంటనే ఆపండి',
    declareClosureTitle: 'ముందస్తు దుకాణం మూసివేత తెలపండి',
    upiCollectBtn: 'UPI ద్వారా చెల్లించండి (మాక్)',
    zeroPrepaymentFee: '₹0 ముందస్తు చెల్లింపు ఫీజు · నేరుగా అసలు తగ్గుతుంది',
    sendMessagePlaceholder: 'మీ లిమిట్, కోత లేదా విరామం గురించి అడగండి...',
    reportComplaint: 'ఫిర్యాదు నమోదు చేయండి',
  },
};

export function formatINRFromPaise(paise: number): string {
  const rupees = Math.round(paise / 100);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(rupees);
}

export function renderMessageTemplate(
  intent: string,
  lang: LanguageCode,
  vars: {
    name: string;
    days?: number;
    amount?: string;
    grievance_contact: string;
  }
): { body: string; back_translation_en: string } {
  const days = vars.days ?? 5;
  const amount = vars.amount ?? '₹0';
  const g = vars.grievance_contact;

  const templates: Record<string, Record<LanguageCode, string>> = {
    stress_checkin: {
      en: `Namaste ${vars.name}. We noticed fewer payments at your shop this week. If business is slow, you can pause repayments for up to ${days} days. Reply 1 to pause, 2 to continue as normal, 3 to talk to a person. You can stop these messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। हमने देखा कि इस हफ्ते आपकी दुकान पर पेमेंट कम आए हैं। यदि काम धीमा है, तो आप ${days} दिनों तक किश्त रोक सकते हैं। रोकने के लिए 1, सामान्य रखने के लिए 2, या बात करने के लिए 3 लिखें। आप ये संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. ఈ వారం మీ దుకాణంలో చెల్లింపులు తక్కువగా ఉన్నట్లు గమనించాము. వ్యాపారం నెమ్మదిగా ఉంటే మీరు ${days} రోజుల వరకు చెల్లింపులను ఆపవచ్చు. ఆపడానికి 1, కొనసాగించడానికి 2, మాట్లాడటానికి 3 అని రిప్లై ఇవ్వండి. మీరు ఈ సందేశాలను ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    holiday_offer: {
      en: `Namaste ${vars.name}. A ${days}-day repayment pause (₹0 daily deduction) is ready for your approval. Interest continues to accrue as per your KFS. Reply 1 to activate, 2 to keep normal schedule. Stop messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। आपकी सहमति के लिए ${days} दिन का भुगतान अवकाश (₹0 दैनिक कटौती) तैयार है। KFS के अनुसार ब्याज लागू रहेगा। शुरू करने के लिए 1 या सामान्य रखने के लिए 2 लिखें। संदेश कभी भी बंद करें। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. మీ ఆమోదం కోసం ${days} రోజుల చెల్లింపు విరామం (₹0 రోజువారీ కోత) సిద్ధంగా ఉంది. KFS ప్రకారం వడ్డీ వర్తిస్తుంది. ప్రారంభించడానికి 1 లేదా కొనసాగించడానికి 2 పంపండి. సందేశాలు ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    holiday_confirmed: {
      en: `Namaste ${vars.name}. Your ${days}-day repayment pause is active. Daily deductions are ₹0 during this pause. You can stop these messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। आपका ${days} दिन का भुगतान अवकाश सक्रिय हो गया है। इस दौरान रोज़ की कटौती ₹0 रहेगी। संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. మీ ${days} రోజుల చెల్లింపు విరామం ప్రారంభమైంది. ఈ సమయంలో రోజువారీ కోత ₹0 ఉంటుంది. సందేశాలను ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    repayment_reminder_soft: {
      en: `Namaste ${vars.name}. Today's adaptive deduction is ${amount} based on your shop's net QR sales. You can stop these messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। आज की आपकी अडैप्टिव कटौती ${amount} है जो आपकी नेट QR बिक्री के अनुसार तय हुई है। संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. మీ నెట్ QR అమ్మకాల ఆధారంగా ఈ రోజు అడాప్టివ్ కోత ${amount}. సందేశాలను ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    limit_change_notice: {
      en: `Namaste ${vars.name}. SuryaFin NBFC Ltd. has refreshed your credit limit to ${amount}. Open the app to see full reasons. Stop messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। SuryaFin NBFC Ltd. ने आपकी क्रेडिट लिमिट ${amount} अपडेट की है। पूरे कारण ऐप में देखें। संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. SuryaFin NBFC Ltd. మీ క్రెడిట్ లిమిట్‌ను ${amount} కు అప్‌డేట్ చేసింది. పూర్తి కారణాలు యాప్‌లో చూడండి. సందేశాలు ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    decline_with_reasons: {
      en: `Namaste ${vars.name}. SuryaFin NBFC Ltd. cannot offer a credit line right now. Check the app for plain-language reasons and steps to qualify. Stop messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। SuryaFin NBFC Ltd. अभी क्रेडिट लाइन नहीं दे पा रही है। सरल कारण और सुधार के तरीके ऐप में देखें। संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. SuryaFin NBFC Ltd. ప్రస్తుతం క్రెడిట్ లైన్ ఇవ్వలేకపోతోంది. కారణాలు మరియు మెరుగుపరిచే విధానం యాప్‌లో చూడండి. సందేశాలు ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
    kfs_ready: {
      en: `Namaste ${vars.name}. Your Key Fact Statement for ${amount} from SuryaFin NBFC Ltd. is ready to review in the app. Stop messages anytime. Help: ${g}`,
      hi: `नमस्ते ${vars.name}। SuryaFin NBFC Ltd. की ओर से ${amount} के लिए आपका मुख्य तथ्य विवरण (KFS) ऐप में तैयार है। संदेश कभी भी बंद कर सकते हैं। मदद: ${g}`,
      te: `నమస్తే ${vars.name}. SuryaFin NBFC Ltd. నుండి ${amount} కోసం మీ KFS యాప్‌లో సిద్ధంగా ఉంది. సందేశాలు ఎప్పుడైనా ఆపవచ్చు. సహాయం: ${g}`,
    },
  };

  const chosen = templates[intent] ?? templates.stress_checkin;
  return {
    body: chosen[lang] ?? chosen.en,
    back_translation_en: chosen.en,
  };
}

export function renderKfsBody(params: {
  lang: LanguageCode;
  lenderName: string;
  merchantName: string;
  bankMasked: string;
  amount: number;
  aprPercent: number;
  bandSharePct: number;
  maxTenureDays: number;
  expectedDaily: { busy_day: number; average_day: number; slow_day: number };
  daysToClear: { fast: number; average: number; slow: number };
  costScenarios: { fast: number; average: number; slow: number };
  coolingOffHours: number;
  grievanceOfficer: string;
  collectionMode?: 'settle_then_sweep' | 'deduct_at_source';
  notificationLagHours?: number;
  maxDebitPerAttemptPaise?: number;
  rail?: 'upi_autopay' | 'enach';
}): string {
  const amt = formatINRFromPaise(params.amount);
  const busy = formatINRFromPaise(params.expectedDaily.busy_day);
  const avg = formatINRFromPaise(params.expectedDaily.average_day);
  const slow = formatINRFromPaise(params.expectedDaily.slow_day);
  const cFast = formatINRFromPaise(params.costScenarios.fast);
  const cAvg = formatINRFromPaise(params.costScenarios.average);
  const cSlow = formatINRFromPaise(params.costScenarios.slow);
  const colMode = params.collectionMode ?? 'settle_then_sweep';
  const lagH = params.notificationLagHours ?? 24;
  const maxDebitStr = formatINRFromPaise(params.maxDebitPerAttemptPaise ?? 1_500_000);
  const railLabel = (params.rail ?? 'upi_autopay') === 'enach' ? 'eNACH' : 'UPI AutoPay';

  if (params.lang === 'hi') {
    const sweepNote =
      colMode === 'settle_then_sweep'
        ? ` दिन के सेटलमेंट के बाद ${lagH} घंटे पूर्व-सूचना के साथ ${railLabel} द्वारा बैंक खाते से वसूली (प्रति प्रयास सीमा ${maxDebitStr}, दिन में अधिकतम 1 प्रयास [CONFIRM])।`
        : '';
    return [
      `मुख्य तथ्य विवरण (Key Fact Statement — KFS)`,
      `1. ऋणदाता (Lender Partner): ${params.lenderName} (विनियमित NBFC, क्रेडिट निर्णय का पूर्ण अधिकार ऋणदाता के पास है)`,
      `2. उधारकर्ता: ${params.merchantName} · प्रत्यक्ष बैंक खाता: ${params.bankMasked} (राशि केवल आपके अपने खाते में जाएगी, किसी तीसरे पक्ष को नहीं)`,
      `3. निकासी राशि (Draw Amount): ${amt} · प्रोसेसिंग शुल्क: ₹0 · पूर्व-भुगतान शुल्क: ₹0`,
      `4. वार्षिक ब्याज दर (APR): ${params.aprPercent.toFixed(1)}% प्रति वर्ष (दैनिक साधारण ब्याज = APR/365, कोई चक्रवृद्धि नहीं; भुगतान पहले ब्याज फिर मूलधन पर लागू होगा)`,
      `5. अडैप्टिव दैनिक पुनर्भुगतान: आपकी दैनिक नेट QR बिक्री का ${params.bandSharePct}% (अधिकतम अवधि ${params.maxTenureDays} दिन)। कटौती कभी भी उस दिन की नेट बिक्री से अधिक नहीं होगी। बंद या शून्य बिक्री वाले दिन कटौती ₹0 होगी।${sweepNote}`,
      `   • तेज़ बिक्री दिन: ~${busy}/दिन (लगभग ${params.daysToClear.fast} दिन · अनुमानित ब्याज ${cFast})`,
      `   • सामान्य बिक्री दिन: ~${avg}/दिन (लगभग ${params.daysToClear.average} दिन · अनुमानित ब्याज ${cAvg})`,
      `   • धीमी बिक्री दिन: ~${slow}/दिन (लगभग ${params.daysToClear.slow} दिन · अनुमानित ब्याज ${cSlow})`,
      `6. कूलिंग-ऑफ अवधि: ${params.coolingOffHours} घंटे। इस अवधि में आप मूलधन लौटाकर बिना किसी जुर्माने के यह निकासी रद्द कर सकते हैं।`,
      `7. शिकायत निवारण अधिकारी (Grievance Officer): ${params.grievanceOfficer}`,
      `8. डेटा व सहमति: आप अपनी संपर्क या डेटा सहमति कभी भी ऐप से वापस ले सकते हैं। [प्रोटोटाइप सिंथेटिक दस्तावेज़ — वास्तविक ऋण नहीं]`,
    ].join('\n\n');
  }

  if (params.lang === 'te') {
    const sweepNote =
      colMode === 'settle_then_sweep'
        ? ` రోజువారీ సెటిల్మెంట్ తర్వాత ${lagH} గంటల ముందస్తు నోటీసుతో ${railLabel} ద్వారా బ్యాంక్ నుండి వసూలు (ఒకసారి గరిష్ట పరిమితి ${maxDebitStr}, రోజుకు 1 సారి మాత్రమే [CONFIRM]).`
        : '';
    return [
      `ముఖ్య వాస్తవ ప్రకటన (Key Fact Statement — KFS)`,
      `1. రుణదాత (Lender Partner): ${params.lenderName} (నియంత్రిత NBFC — క్రెడిట్ నిర్ణయం పూర్తిగా రుణదాతదే)`,
      `2. వ్యాపారి: ${params.merchantName} · నేరుగా బ్యాంక్ ఖాతా: ${params.bankMasked} (డబ్బు మీ స్వంత ఖాతాలో మాత్రమే జమ అవుతుంది)`,
      `3. తీసుకునే మొత్తం: ${amt} · ప్రాసెసింగ్ ఫీజు: ₹0 · ముందస్తు చెల్లింపు జరిమానా: ₹0`,
      `4. వార్షిక వడ్డీ రేటు (APR): ${params.aprPercent.toFixed(1)}% (రోజువారీ సాధారణ వడ్డీ = APR/365; చెల్లింపు ముందుగా వడ్డీకి, తర్వాత అసలుకు వర్తిస్తుంది)`,
      `5. అడాప్టివ్ రోజువారీ చెల్లింపు: మీ రోజువారీ నెట్ QR సెటిల్మెంట్‌లో ${params.bandSharePct}% (గరిష్ట కాలపరిమితి ${params.maxTenureDays} రోజులు). రోజు అమ్మకాల కంటే ఎక్కువ ఎప్పుడూ కట్ కాదు. శూన్య అమ్మకాల రోజు ₹0.${sweepNote}`,
      `   • ఎక్కువ అమ్మకాల రోజు: ~${busy}/రోజు (~${params.daysToClear.fast} రోజులు · అంచనా వడ్డీ ${cFast})`,
      `   • సాధారణ రోజు: ~${avg}/రోజు (~${params.daysToClear.average} రోజులు · అంచనా వడ్డీ ${cAvg})`,
      `   • తక్కువ అమ్మకాల రోజు: ~${slow}/రోజు (~${params.daysToClear.slow} రోజులు · అంచనా వడ్డీ ${cSlow})`,
      `6. కూలింగ్-ఆఫ్ వ్యవధి: ${params.coolingOffHours} గంటలు. ఈ సమయంలో ఎటువంటి పెనాల్టీ లేకుండా రద్దు చేసుకోవచ్చు.`,
      `7. ఫిర్యాదుల అధికారి (Grievance Officer): ${params.grievanceOfficer}`,
      `8. డేటా & అనుమతి: మీరు ఎప్పుడైనా మీ అనుమతిని ఉపసంహరించుకోవచ్చు. [ప్రోటోటైప్ సింథటిక్ KFS — నిజమైన రుణం కాదు]`,
    ].join('\n\n');
  }

  const sweepEn =
    colMode === 'settle_then_sweep'
      ? ` Collection mode: settle-then-sweep via ${railLabel} e-mandate after ${lagH}h pre-debit notice, capped at ${maxDebitStr} per attempt and 1 debit per day [CONFIRM].`
      : ` Collection mode: deduct-at-source [CONFIRM: may not be permitted].`;

  return [
    `KEY FACT STATEMENT (KFS) — REVOLVING ADAPTIVE CREDIT LINE`,
    `1. Regulated Lender Partner: ${params.lenderName} (Credit underwriting and funds belong exclusively to the lender; the platform acts solely as Lending Service Provider.)`,
    `2. Borrower & Direct Bank Flow: ${params.merchantName} · Direct Borrower Account: ${params.bankMasked}. Funds flow directly from lender to your bank account; third-party payees are blocked.`,
    `3. Draw Amount & Fees: ${amt} · Processing Fee: ₹0 · Prepayment / Early Repayment Charge: ₹0 [CONFIRM].`,
    `4. Annualised Percentage Rate (APR): ${params.aprPercent.toFixed(1)}% p.a. Daily simple accrual = APR / 365 on outstanding principal only (non-compounding). Repayments apply to accrued interest first, then principal.`,
    `5. Adaptive Daily Repayment: ${params.bandSharePct}% of daily net QR settlement, bounded by tenure-remaining floor (outstanding / days_remaining within ${params.maxTenureDays}d) and daily cap (outstanding / 20), strictly capped at that day's net settlement. Zero sales or active Holiday = ₹0 due.${sweepEn}`,
    `   • Busy sales day (P90 empirical): ~${busy}/day (est. ${params.daysToClear.fast} days · est. total interest ${cFast})`,
    `   • Average sales day (P50 empirical): ~${avg}/day (est. ${params.daysToClear.average} days · est. total interest ${cAvg})`,
    `   • Slow sales day (P10 empirical): ~${slow}/day (est. ${params.daysToClear.slow} days · est. total interest ${cSlow})`,
    `6. Cooling-Off / Exit Period: ${params.coolingOffHours} hours from disbursal. You may cancel this draw inside ${params.coolingOffHours} hours with zero penalty (proportionate APR interest rule per RBI DLG [CONFIRM]).`,
    `7. Grievance Redressal Officer: ${params.grievanceOfficer}`,
    `8. Explicit Revocable Consent & Data Localisation: Data region IN. Separate consents per purpose; revoke contact or data processing anytime. [Synthetic Prototype Disclosure — No Real Money Moves]`,
  ].join('\n\n');
}
