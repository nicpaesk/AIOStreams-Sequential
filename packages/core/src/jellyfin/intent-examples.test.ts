import { deepStrictEqual, notStrictEqual, strictEqual } from 'node:assert';
import { test } from 'node:test';
import '../index.js';
import { AISearchPreset } from '../presets/aiSearch.js';
import { classifySearchIntent } from './search-intent.js';

// Keep these queries independent of the classifier's vocabulary. Each row has
// a recommendation or plot request, a category, and a real film title.
const examples: Record<string, [string, string, string]> = {
  af: ['rolprente soos Titanic', 'gruwelfilms', 'Fiela se Kind'],
  ar: ['أفلام مثل تيتانيك', 'أفلام رعب', 'الفيل الأزرق'],
  be: ['фільмы пра космас', 'фільмы жахаў', 'Ідзі і глядзі'],
  bg: ['филми като Титаник', 'филми на ужасите', 'Козият рог'],
  bn: ['টাইটানিকের মতো সিনেমা', 'ভৌতিক সিনেমা', 'পথের পাঁচালী'],
  ca: ['pel·lícules com Matrix', 'pel·lícules de terror', 'Pa negre'],
  ch: ['pelíkula siha put i gera', 'pelíkulan Krismas', "Shiro's Head"],
  cs: ['filmy jako Interstellar', 'hororové filmy', 'Kolja'],
  cy: ['ffilmiau fel Titanic', 'ffilmiau arswyd', 'Hedd Wyn'],
  da: ['film som Titanic', 'gyserfilm', 'Jagten'],
  de: ['Filme wie Interstellar', 'Horrorfilme', 'Das Leben der Anderen'],
  el: ['ταινίες σαν τον Τιτανικό', 'ταινίες τρόμου', 'Πολίτικη Κουζίνα'],
  en: [
    'movies where a detective loses his memory',
    'horror movies',
    'About Time',
  ],
  eo: ['filmoj kiel Titanic', 'hororaj filmoj', 'Angoroj'],
  es: [
    'recomiéndame películas como Interstellar',
    'películas de terror',
    'El laberinto del fauno',
  ],
  et: ['filmid nagu Titanic', 'õudusfilmid', 'Kevade'],
  eu: ['Titanic bezalako filmak', 'beldurrezko filmak', 'Handia'],
  fa: ['فیلم‌هایی مثل تایتانیک', 'فیلم ترسناک', 'جدایی نادر از سیمین'],
  fi: ['elokuvia kuten Titanic', 'kauhuelokuvat', 'Tuntematon sotilas'],
  fr: [
    'Je cherche un film comme Amélie',
    'films de Noël',
    'Le Fabuleux Destin d’Amélie Poulain',
  ],
  ga: ['scannáin cosúil le Titanic', 'scannáin uafáis', 'An Cailín Ciúin'],
  gl: ['películas como Titanic', 'películas de terror', 'O que arde'],
  he: ['סרטים כמו טיטניק', 'סרטי אימה', 'ואלס עם באשיר'],
  hi: ['टाइटैनिक जैसी फ़िल्में', 'डरावनी फ़िल्में', 'शोले'],
  hr: ['filmovi poput Titanica', 'horor filmovi', 'Tko pjeva zlo ne misli'],
  hu: ['a Titanichoz hasonló filmek', 'horrorfilmek', 'Saul fia'],
  id: ['film seperti Titanic', 'film horor', 'Laskar Pelangi'],
  is: ['myndir eins og Titanic', 'hryllingsmyndir', 'Hrútar'],
  it: ['film sui viaggi nel tempo', 'film horror', 'La vita è bella'],
  ja: ['インターステラーのような映画', 'ホラー映画', '千と千尋の神隠し'],
  ka: ['ტიტანიკის მსგავსი ფილმები', 'საშინელებათა ფილმები', 'მონანიება'],
  kk: ['Титаник сияқты фильмдер', 'қорқынышты фильмдер', 'Менің атым Қожа'],
  kn: ['ಟೈಟಾನಿಕ್‌ನಂತಹ ಸಿನಿಮಾಗಳು', 'ಭಯಾನಕ ಚಲನಚಿತ್ರಗಳು', 'ಕಾಂತಾರ'],
  ko: ['인터스텔라 같은 영화', '공포 영화', '기생충'],
  ky: ['Титаник сыяктуу тасмалар', 'коркунучтуу тасмалар', 'Бешкемпир'],
  lt: ['filmai kaip Titanikas', 'siaubo filmai', 'Velnio nuotaka'],
  lv: ['filmas kā Titāniks', 'šausmu filmas', 'Straume'],
  ml: ['ടൈറ്റാനിക് പോലെയുള്ള സിനിമകൾ', 'ഹൊറർ സിനിമകൾ', 'ദൃശ്യം'],
  mr: ['टायटॅनिकसारखे चित्रपट', 'भयावह चित्रपट', 'सैराट'],
  ms: ['filem seperti Titanic', 'filem seram', 'Sepet'],
  nb: ['filmer som Titanic', 'skrekkfilmer', 'Trolljegeren'],
  nl: ['films zoals Interstellar', 'horrorfilms', 'Zwartboek'],
  no: ['filmer om romfart', 'julefilmer', 'Flåklypa Grand Prix'],
  pa: ['ਟਾਈਟੈਨਿਕ ਵਰਗੀਆਂ ਫ਼ਿਲਮਾਂ', 'ਡਰਾਉਣੀਆਂ ਫ਼ਿਲਮਾਂ', 'ਅੰਗਰੇਜ'],
  pl: ['filmy podobne do Interstellar', 'filmy świąteczne', 'Dzień świra'],
  pt: ['filmes como Interestelar', 'filmes de terror', 'Cidade de Deus'],
  ro: ['filme ca Titanic', 'filme de groază', 'Aferim!'],
  ru: ['посоветуй фильмы про космос', 'фильмы ужасов', 'Солярис'],
  si: ['ටයිටැනික් වගේ චිත්‍රපට', 'හොල්මන් චිත්‍රපට', 'ගම්පෙරළිය'],
  sk: ['filmy ako Titanic', 'hororové filmy', 'Obchod na korze'],
  sl: ['filmi kot Titanic', 'božični filmi', 'Kekec'],
  sq: ['filma si Titanic', 'filma horror', 'Lulëkuqet mbi mure'],
  sr: ['филмови попут Титаника', 'хорор филмови', 'Ко то тамо пева'],
  sv: ['filmer som Titanic', 'skräckfilmer', 'Det sjunde inseglet'],
  ta: ['டைட்டானிக் போன்ற திரைப்படங்கள்', 'திகில் படங்கள்', 'நாயகன்'],
  te: ['టైటానిక్ లాంటి సినిమాలు', 'హారర్ సినిమాలు', 'బాహుబలి'],
  th: ['หนังที่คล้ายกับไททานิค', 'หนังผี', 'แฟนฉัน'],
  tl: [
    'mga pelikulang tulad ng Titanic',
    'mga pelikulang katatakutan',
    'Himala',
  ],
  tr: ['Titanik gibi filmler', 'korku filmleri', 'Babam ve Oğlum'],
  uk: ['фільми на кшталт Титаніка', 'фільми жахів', 'Тіні забутих предків'],
  vi: ['phim giống Titanic', 'phim kinh dị', 'Mắt biếc'],
  zh: ['类似星际穿越的电影', '恐怖电影', '卧虎藏龙'],
  zu: [
    'amafilimu afana neTitanic',
    'amafilimu asabisayo',
    'U-Carmen eKhayelitsha',
  ],
};

test('intent examples cover every language offered by AI Search', () => {
  const languages = new Set(
    AISearchPreset['languages'].map(({ value }) => value.split('-')[0])
  );
  deepStrictEqual(new Set(Object.keys(examples)), languages);
});

const intents = ['descriptive', 'ambiguous', 'ordinary'] as const;
for (const [column, expected] of intents.entries()) {
  test(`multilingual search intent classifies ${expected} queries`, () => {
    const failures = [];
    for (const [language, queries] of Object.entries(examples)) {
      const term = queries[column];
      const actual = classifySearchIntent(term);
      if (actual !== expected) failures.push({ language, term, actual });
    }
    deepStrictEqual(failures, []);
  });
}

test('request words or a medium in a title do not warrant AI priority', () => {
  for (const term of [
    'Show Me Love',
    'Find Me Guilty',
    'The Movie of My Life',
    'Scary Movie',
    'Le Film de ma vie',
    'Der Film deines Lebens',
    'La película de mi vida',
    'Como agua para chocolate',
    'Una storia come tante',
    'Хочу как ты',
    '消失的她',
    '大电影之数百亿',
    '僕のヒーローアカデミア THE MOVIE',
    '영화는 영화다',
  ]) {
    notStrictEqual(classifySearchIntent(term), 'descriptive', term);
  }
});

test('a provider title match protects even queries that read like requests', () => {
  for (const name of [
    'A Film About Coffee',
    'Un film comme les autres',
    'Кино про кино',
    '영화 같은 인생',
    '關於我和鬼變成家人的那件事',
  ]) {
    const title = { name, id: '1', type: 'movie' as const };
    strictEqual(
      classifySearchIntent(name.toLowerCase(), [[title]], []),
      'ordinary',
      name
    );
  }
});
