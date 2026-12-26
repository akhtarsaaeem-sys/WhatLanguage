(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WL_LANGUAGES = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Groups are for the settings interface only. Selection uses WL_SELECTION
  // and never looks at these labels, ordering, or counts.
  const GROUPS = [
    { id: 'european', label: 'European' },
    { id: 'asian', label: 'Asian' },
    { id: 'middle-eastern', label: 'Middle Eastern' },
    { id: 'african', label: 'African' },
    { id: 'other', label: 'Other' }
  ];

  const LANGUAGES = [
    { code: 'af', name: 'Afrikaans', native: 'Afrikaans', group: 'african' },
    { code: 'sq', name: 'Albanian', native: 'Shqip', group: 'european' },
    { code: 'am', name: 'Amharic', native: 'አማርኛ', group: 'african' },
    { code: 'ar', name: 'Arabic', native: 'العربية', group: 'middle-eastern' },
    { code: 'hy', name: 'Armenian', native: 'Հայերեն', group: 'middle-eastern' },
    { code: 'az', name: 'Azerbaijani', native: 'Azərbaycanca', group: 'middle-eastern' },
    { code: 'eu', name: 'Basque', native: 'Euskara', group: 'european' },
    { code: 'be', name: 'Belarusian', native: 'Беларуская', group: 'european' },
    { code: 'bn', name: 'Bengali', native: 'বাংলা', group: 'asian' },
    { code: 'bs', name: 'Bosnian', native: 'Bosanski', group: 'european' },
    { code: 'bg', name: 'Bulgarian', native: 'Български', group: 'european' },
    { code: 'my', name: 'Burmese', native: 'မြန်မာ', group: 'asian' },
    { code: 'ca', name: 'Catalan', native: 'Català', group: 'european' },
    { code: 'zh-CN', name: 'Chinese (Simplified)', native: '简体中文', group: 'asian' },
    { code: 'zh-TW', name: 'Chinese (Traditional)', native: '繁體中文', group: 'asian' },
    { code: 'hr', name: 'Croatian', native: 'Hrvatski', group: 'european' },
    { code: 'cs', name: 'Czech', native: 'Čeština', group: 'european' },
    { code: 'da', name: 'Danish', native: 'Dansk', group: 'european' },
    { code: 'nl', name: 'Dutch', native: 'Nederlands', group: 'european' },
    { code: 'en', name: 'English', native: 'English', group: 'european' },
    { code: 'eo', name: 'Esperanto', native: 'Esperanto', group: 'other' },
    { code: 'et', name: 'Estonian', native: 'Eesti', group: 'european' },
    { code: 'tl', name: 'Filipino', native: 'Filipino', group: 'asian' },
    { code: 'fi', name: 'Finnish', native: 'Suomi', group: 'european' },
    { code: 'fr', name: 'French', native: 'Français', group: 'european' },
    { code: 'gl', name: 'Galician', native: 'Galego', group: 'european' },
    { code: 'ka', name: 'Georgian', native: 'ქართული', group: 'middle-eastern' },
    { code: 'de', name: 'German', native: 'Deutsch', group: 'european' },
    { code: 'el', name: 'Greek', native: 'Ελληνικά', group: 'european' },
    { code: 'gu', name: 'Gujarati', native: 'ગુજરાતી', group: 'asian' },
    { code: 'ha', name: 'Hausa', native: 'Hausa', group: 'african' },
    { code: 'he', name: 'Hebrew', native: 'עברית', group: 'middle-eastern' },
    { code: 'hi', name: 'Hindi', native: 'हिन्दी', group: 'asian' },
    { code: 'hu', name: 'Hungarian', native: 'Magyar', group: 'european' },
    { code: 'is', name: 'Icelandic', native: 'Íslenska', group: 'european' },
    { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia', group: 'asian' },
    { code: 'ga', name: 'Irish', native: 'Gaeilge', group: 'european' },
    { code: 'it', name: 'Italian', native: 'Italiano', group: 'european' },
    { code: 'ja', name: 'Japanese', native: '日本語', group: 'asian' },
    { code: 'kn', name: 'Kannada', native: 'ಕನ್ನಡ', group: 'asian' },
    { code: 'kk', name: 'Kazakh', native: 'Қазақша', group: 'asian' },
    { code: 'km', name: 'Khmer', native: 'ខ្មែរ', group: 'asian' },
    { code: 'ko', name: 'Korean', native: '한국어', group: 'asian' },
    { code: 'lo', name: 'Lao', native: 'ລາວ', group: 'asian' },
    { code: 'lv', name: 'Latvian', native: 'Latviešu', group: 'european' },
    { code: 'lt', name: 'Lithuanian', native: 'Lietuvių', group: 'european' },
    { code: 'lb', name: 'Luxembourgish', native: 'Lëtzebuergesch', group: 'european' },
    { code: 'mk', name: 'Macedonian', native: 'Македонски', group: 'european' },
    { code: 'mg', name: 'Malagasy', native: 'Malagasy', group: 'african' },
    { code: 'ms', name: 'Malay', native: 'Bahasa Melayu', group: 'asian' },
    { code: 'ml', name: 'Malayalam', native: 'മലയാളം', group: 'asian' },
    { code: 'mt', name: 'Maltese', native: 'Malti', group: 'european' },
    { code: 'mr', name: 'Marathi', native: 'मराठी', group: 'asian' },
    { code: 'mn', name: 'Mongolian', native: 'Монгол', group: 'asian' },
    { code: 'ne', name: 'Nepali', native: 'नेपाली', group: 'asian' },
    { code: 'no', name: 'Norwegian', native: 'Norsk', group: 'european' },
    { code: 'fa', name: 'Persian', native: 'فارسی', group: 'middle-eastern' },
    { code: 'pl', name: 'Polish', native: 'Polski', group: 'european' },
    { code: 'pt', name: 'Portuguese', native: 'Português', group: 'european' },
    { code: 'pa', name: 'Punjabi', native: 'ਪੰਜਾਬੀ', group: 'asian' },
    { code: 'ro', name: 'Romanian', native: 'Română', group: 'european' },
    { code: 'ru', name: 'Russian', native: 'Русский', group: 'european' },
    { code: 'sr', name: 'Serbian', native: 'Српски', group: 'european' },
    { code: 'si', name: 'Sinhala', native: 'සිංහල', group: 'asian' },
    { code: 'sk', name: 'Slovak', native: 'Slovenčina', group: 'european' },
    { code: 'sl', name: 'Slovenian', native: 'Slovenščina', group: 'european' },
    { code: 'es', name: 'Spanish', native: 'Español', group: 'european' },
    { code: 'sw', name: 'Swahili', native: 'Kiswahili', group: 'african' },
    { code: 'sv', name: 'Swedish', native: 'Svenska', group: 'european' },
    { code: 'ta', name: 'Tamil', native: 'தமிழ்', group: 'asian' },
    { code: 'te', name: 'Telugu', native: 'తెలుగు', group: 'asian' },
    { code: 'th', name: 'Thai', native: 'ไทย', group: 'asian' },
    { code: 'tr', name: 'Turkish', native: 'Türkçe', group: 'middle-eastern' },
    { code: 'uk', name: 'Ukrainian', native: 'Українська', group: 'european' },
    { code: 'ur', name: 'Urdu', native: 'اردو', group: 'asian' },
    { code: 'uz', name: 'Uzbek', native: 'Oʻzbekcha', group: 'asian' },
    { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt', group: 'asian' },
    { code: 'cy', name: 'Welsh', native: 'Cymraeg', group: 'european' },
    { code: 'yo', name: 'Yoruba', native: 'Yorùbá', group: 'african' },
    { code: 'zu', name: 'Zulu', native: 'isiZulu', group: 'african' },

    // Broader international coverage (African, Asian, Middle Eastern and other).
    { code: 'so', name: 'Somali', native: 'Soomaali', group: 'african' },
    { code: 'sn', name: 'Shona', native: 'ChiShona', group: 'african' },
    { code: 'st', name: 'Southern Sotho', native: 'Sesotho', group: 'african' },
    { code: 'xh', name: 'Xhosa', native: 'isiXhosa', group: 'african' },
    { code: 'ig', name: 'Igbo', native: 'Igbo', group: 'african' },
    { code: 'rw', name: 'Kinyarwanda', native: 'Ikinyarwanda', group: 'african' },
    { code: 'ny', name: 'Chichewa', native: 'Chichewa', group: 'african' },
    { code: 'lg', name: 'Ganda', native: 'Luganda', group: 'african' },
    { code: 'om', name: 'Oromo', native: 'Afaan Oromoo', group: 'african' },
    { code: 'tn', name: 'Setswana', native: 'Setswana', group: 'african' },
    { code: 'ts', name: 'Tsonga', native: 'Xitsonga', group: 'african' },
    { code: 'ak', name: 'Twi', native: 'Twi', group: 'african' },
    { code: 'bm', name: 'Bambara', native: 'Bamanankan', group: 'african' },
    { code: 'ln', name: 'Lingala', native: 'Lingála', group: 'african' },
    { code: 'wo', name: 'Wolof', native: 'Wolof', group: 'african' },
    { code: 'ff', name: 'Fulah', native: 'Fulfulde', group: 'african' },
    { code: 'ky', name: 'Kyrgyz', native: 'Кыргызча', group: 'asian' },
    { code: 'tg', name: 'Tajik', native: 'Тоҷикӣ', group: 'asian' },
    { code: 'sd', name: 'Sindhi', native: 'سنڌي', group: 'asian' },
    { code: 'su', name: 'Sundanese', native: 'Basa Sunda', group: 'asian' },
    { code: 'ceb', name: 'Cebuano', native: 'Cebuano', group: 'asian' },
    { code: 'hmn', name: 'Hmong', native: 'Hmoob', group: 'asian' },
    { code: 'jv', name: 'Javanese', native: 'Basa Jawa', group: 'asian' },
    { code: 'ps', name: 'Pashto', native: 'پښتو', group: 'middle-eastern' },
    { code: 'ckb', name: 'Kurdish (Sorani)', native: 'کوردیی ناوەندی', group: 'middle-eastern' },
    { code: 'la', name: 'Latin', native: 'Latina', group: 'other' },
    { code: 'mi', name: 'Māori', native: 'te reo Māori', group: 'other' },
    { code: 'sm', name: 'Samoan', native: 'Gagana Samoa', group: 'other' },
    { code: 'haw', name: 'Hawaiian', native: 'ʻŌlelo Hawaiʻi', group: 'other' },
    { code: 'qu', name: 'Quechua', native: 'Runasimi', group: 'other' },
    { code: 'gn', name: 'Guarani', native: 'Avañeʼẽ', group: 'other' },
    { code: 'yi', name: 'Yiddish', native: 'ייִדיש', group: 'other' }
  ].map(function (language) {
    return {
      code: language.code,
      name: language.name,
      native: language.native,
      group: language.group,
      google: language.code,
      mymemory: language.code
    };
  });

  const LANGUAGE_MAP = Object.create(null);
  for (const language of LANGUAGES) LANGUAGE_MAP[language.code] = language;

  const CODES = LANGUAGES.map(function (language) { return language.code; });

  function getLanguage(code) {
    return LANGUAGE_MAP[code] || null;
  }

  function isLanguageCode(code) {
    return typeof code === 'string' && Boolean(LANGUAGE_MAP[code]);
  }

  function getGroup(groupId) {
    for (const group of GROUPS) if (group.id === groupId) return group;
    return null;
  }

  return {
    GROUPS: GROUPS,
    LANGUAGES: LANGUAGES,
    LANGUAGE_MAP: LANGUAGE_MAP,
    CODES: CODES,
    getLanguage: getLanguage,
    isLanguageCode: isLanguageCode,
    getGroup: getGroup
  };
});
