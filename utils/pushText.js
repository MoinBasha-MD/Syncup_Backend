/** Push texts for knocks, matches and joins, in the receiver's own language. `{name}` and `{what}` are filled in. */
const TEXT = {
  en: {
    knock: ['{name} is knocking', { quick: 'Quick question', catch_up: 'Just to catch up', important: 'It\'s important', none: 'Wants to call you' }],
    reply: ['{name} answered your knock', { come_in: 'Come in, call now', ten_min: 'Call me in 10 minutes', text_me: 'Text me instead', not_now: 'Not now, sorry' }],
    wave: ['{name} waved at you', { none: 'Wave back?' }],
    nudge: ['{name} is thinking of you', { none: 'Share what you\'re up to' }],
    text: ['{name} wants to chat', { none: 'Whenever you have a moment' }],
    emergency: ['Urgent: {name}', { none: 'Please get in touch now' }],
    bothIn: ['You and {name} are both in', { chai: 'Chai?', food: 'Food?', walk: 'A walk?', sport: 'A game outside?', game: 'Gaming?', movie: 'A movie?', study: 'Study together?', drive: 'A drive?', shopping: 'Shopping?', talk: 'A long talk?' }],
    joined: ['{name} joined you', { none: '{what}, together' }],
    sos: ['SOS: {name} needs help', { place: 'Tap to see where they are', none: 'Please call them now' }],
    around: ['You and {name} both said yes', { none: 'Say hi' }],
  },
  hi: {
    knock: ['{name} दस्तक दे रहे हैं', { quick: 'एक छोटा सा सवाल', catch_up: 'बस हाल-चाल के लिए', important: 'ज़रूरी है', none: 'आपको कॉल करना चाहते हैं' }],
    reply: ['{name} ने आपकी दस्तक का जवाब दिया', { come_in: 'आइए, अभी कॉल करें', ten_min: '10 मिनट में कॉल करें', text_me: 'मैसेज कर दें', not_now: 'अभी नहीं, माफ़ करें' }],
    wave: ['{name} ने आपको हाथ हिलाया', { none: 'आप भी हाथ हिलाएँ?' }],
    nudge: ['{name} आपको याद कर रहे हैं', { none: 'बताएँ आप क्या कर रहे हैं' }],
    text: ['{name} चैट करना चाहते हैं', { none: 'जब भी आपके पास समय हो' }],
    emergency: ['ज़रूरी: {name}', { none: 'कृपया अभी संपर्क करें' }],
    bothIn: ['आप और {name} दोनों तैयार हैं', { chai: 'चाय?', food: 'खाना?', walk: 'टहलने चलें?', sport: 'बाहर खेलें?', game: 'गेमिंग?', movie: 'फ़िल्म?', study: 'साथ पढ़ें?', drive: 'ड्राइव?', shopping: 'शॉपिंग?', talk: 'लंबी बातचीत?' }],
    joined: ['{name} आपके साथ जुड़े', { none: '{what}, साथ में' }],
    sos: ['SOS: {name} को मदद चाहिए', { place: 'कहाँ हैं, देखने के लिए टैप करें', none: 'कृपया अभी उन्हें कॉल करें' }],
    around: ['आप और {name} दोनों ने हाँ कहा', { none: 'नमस्ते कहें' }],
  },
  ta: {
    knock: ['{name} கதவைத் தட்டுகிறார்', { quick: 'ஒரு சிறிய கேள்வி', catch_up: 'சும்மா பேச', important: 'இது முக்கியம்', none: 'உங்களை அழைக்க விரும்புகிறார்' }],
    reply: ['{name} பதிலளித்தார்', { come_in: 'வாருங்கள், இப்போது அழையுங்கள்', ten_min: '10 நிமிடத்தில் அழையுங்கள்', text_me: 'மெசேஜ் அனுப்புங்கள்', not_now: 'இப்போது முடியாது, மன்னிக்கவும்' }],
    wave: ['{name} கை அசைத்தார்', { none: 'நீங்களும் அசைக்கவா?' }],
    nudge: ['{name} உங்களை நினைக்கிறார்', { none: 'என்ன செய்கிறீர்கள் என்று பகிருங்கள்' }],
    text: ['{name} அரட்டை அடிக்க விரும்புகிறார்', { none: 'உங்களுக்கு நேரம் கிடைக்கும்போது' }],
    emergency: ['அவசரம்: {name}', { none: 'இப்போதே தொடர்பு கொள்ளவும்' }],
    bothIn: ['நீங்களும் {name}-ம் தயார்', { chai: 'டீ?', food: 'சாப்பாடு?', walk: 'நடைப்பயிற்சி?', sport: 'வெளியே விளையாட்டு?', game: 'கேமிங்?', movie: 'திரைப்படம்?', study: 'சேர்ந்து படிக்கலாமா?', drive: 'டிரைவ்?', shopping: 'ஷாப்பிங்?', talk: 'நீண்ட உரையாடல்?' }],
    joined: ['{name} உங்களுடன் சேர்ந்தார்', { none: '{what}, ஒன்றாக' }],
    sos: ['SOS: {name}-க்கு உதவி தேவை', { place: 'எங்கே இருக்கிறார் என்று பார்க்கத் தட்டவும்', none: 'இப்போதே அவரை அழையுங்கள்' }],
    around: ['நீங்களும் {name}-ம் ஆம் என்றீர்கள்', { none: 'வணக்கம் சொல்லுங்கள்' }],
  },
  te: {
    knock: ['{name} తలుపు తడుతున్నారు', { quick: 'ఒక చిన్న ప్రశ్న', catch_up: 'ఊరికే మాట్లాడటానికి', important: 'ఇది ముఖ్యం', none: 'మీకు కాల్ చేయాలనుకుంటున్నారు' }],
    reply: ['{name} మీకు జవాబిచ్చారు', { come_in: 'రండి, ఇప్పుడే కాల్ చేయండి', ten_min: '10 నిమిషాల్లో కాల్ చేయండి', text_me: 'మెసేజ్ చేయండి', not_now: 'ఇప్పుడు కాదు, క్షమించండి' }],
    wave: ['{name} చేయి ఊపారు', { none: 'మీరూ ఊపుతారా?' }],
    nudge: ['{name} మిమ్మల్ని గుర్తు చేసుకుంటున్నారు', { none: 'ఏం చేస్తున్నారో షేర్ చేయండి' }],
    text: ['{name} చాట్ చేయాలనుకుంటున్నారు', { none: 'మీకు వీలైనప్పుడు' }],
    emergency: ['అత్యవసరం: {name}', { none: 'దయచేసి ఇప్పుడే సంప్రదించండి' }],
    bothIn: ['మీరు, {name} ఇద్దరూ సిద్ధం', { chai: 'చాయ్?', food: 'భోజనం?', walk: 'నడకకు?', sport: 'బయట ఆట?', game: 'గేమింగ్?', movie: 'సినిమా?', study: 'కలిసి చదువుదామా?', drive: 'డ్రైవ్?', shopping: 'షాపింగ్?', talk: 'సుదీర్ఘ సంభాషణ?' }],
    joined: ['{name} మీతో చేరారు', { none: '{what}, కలిసి' }],
    sos: ['SOS: {name}కు సహాయం కావాలి', { place: 'ఎక్కడ ఉన్నారో చూడటానికి ట్యాప్ చేయండి', none: 'దయచేసి ఇప్పుడే కాల్ చేయండి' }],
    around: ['మీరు, {name} ఇద్దరూ అవునన్నారు', { none: 'హాయ్ చెప్పండి' }],
  },
  ml: {
    knock: ['{name} മുട്ടുന്നു', { quick: 'ഒരു ചെറിയ ചോദ്യം', catch_up: 'വെറുതെ സംസാരിക്കാൻ', important: 'ഇത് പ്രധാനമാണ്', none: 'നിങ്ങളെ വിളിക്കാൻ ആഗ്രഹിക്കുന്നു' }],
    reply: ['{name} മറുപടി നൽകി', { come_in: 'വരൂ, ഇപ്പോൾ വിളിക്കൂ', ten_min: '10 മിനിറ്റിൽ വിളിക്കൂ', text_me: 'മെസേജ് അയയ്ക്കൂ', not_now: 'ഇപ്പോൾ പറ്റില്ല, ക്ഷമിക്കണം' }],
    wave: ['{name} കൈ വീശി', { none: 'തിരിച്ചും വീശണോ?' }],
    nudge: ['{name} നിങ്ങളെ ഓർക്കുന്നു', { none: 'എന്താണ് ചെയ്യുന്നതെന്ന് പങ്കിടൂ' }],
    text: ['{name} ചാറ്റ് ചെയ്യാൻ ആഗ്രഹിക്കുന്നു', { none: 'നിങ്ങൾക്ക് സമയമുള്ളപ്പോൾ' }],
    emergency: ['അടിയന്തരം: {name}', { none: 'ദയവായി ഇപ്പോൾ ബന്ധപ്പെടൂ' }],
    bothIn: ['നിങ്ങളും {name}-ഉം തയ്യാർ', { chai: 'ചായ?', food: 'ഭക്ഷണം?', walk: 'നടത്തം?', sport: 'പുറത്ത് കളി?', game: 'ഗെയിമിംഗ്?', movie: 'സിനിമ?', study: 'ഒരുമിച്ച് പഠിക്കാം?', drive: 'ഡ്രൈവ്?', shopping: 'ഷോപ്പിംഗ്?', talk: 'നീണ്ട സംസാരം?' }],
    joined: ['{name} നിങ്ങളോടൊപ്പം ചേർന്നു', { none: '{what}, ഒരുമിച്ച്' }],
    sos: ['SOS: {name}-ന് സഹായം വേണം', { place: 'എവിടെയാണെന്ന് കാണാൻ ടാപ്പ് ചെയ്യുക', none: 'ദയവായി ഇപ്പോൾ തന്നെ വിളിക്കുക' }],
    around: ['നിങ്ങളും {name}-ഉം സമ്മതിച്ചു', { none: 'ഹായ് പറയൂ' }],
  },
  kn: {
    knock: ['{name} ಬಾಗಿಲು ತಟ್ಟುತ್ತಿದ್ದಾರೆ', { quick: 'ಒಂದು ಸಣ್ಣ ಪ್ರಶ್ನೆ', catch_up: 'ಸುಮ್ಮನೆ ಮಾತಾಡಲು', important: 'ಇದು ಮುಖ್ಯ', none: 'ನಿಮಗೆ ಕರೆ ಮಾಡಲು ಬಯಸುತ್ತಾರೆ' }],
    reply: ['{name} ನಿಮಗೆ ಉತ್ತರಿಸಿದರು', { come_in: 'ಬನ್ನಿ, ಈಗ ಕರೆ ಮಾಡಿ', ten_min: '10 ನಿಮಿಷದಲ್ಲಿ ಕರೆ ಮಾಡಿ', text_me: 'ಮೆಸೇಜ್ ಮಾಡಿ', not_now: 'ಈಗ ಆಗಲ್ಲ, ಕ್ಷಮಿಸಿ' }],
    wave: ['{name} ಕೈ ಬೀಸಿದರು', { none: 'ನೀವೂ ಕೈ ಬೀಸುವಿರಾ?' }],
    nudge: ['{name} ನಿಮ್ಮನ್ನು ನೆನಪಿಸಿಕೊಳ್ಳುತ್ತಿದ್ದಾರೆ', { none: 'ಏನು ಮಾಡುತ್ತಿದ್ದೀರಿ ಎಂದು ಹಂಚಿಕೊಳ್ಳಿ' }],
    text: ['{name} ಚಾಟ್ ಮಾಡಲು ಬಯಸುತ್ತಾರೆ', { none: 'ನಿಮಗೆ ಸಮಯ ಸಿಕ್ಕಾಗ' }],
    emergency: ['ತುರ್ತು: {name}', { none: 'ದಯವಿಟ್ಟು ಈಗಲೇ ಸಂಪರ್ಕಿಸಿ' }],
    bothIn: ['ನೀವು ಮತ್ತು {name} ಇಬ್ಬರೂ ಸಿದ್ಧ', { chai: 'ಚಹಾ?', food: 'ಊಟ?', walk: 'ವಾಕಿಂಗ್?', sport: 'ಹೊರಗೆ ಆಟ?', game: 'ಗೇಮಿಂಗ್?', movie: 'ಸಿನಿಮಾ?', study: 'ಒಟ್ಟಿಗೆ ಓದೋಣವೇ?', drive: 'ಡ್ರೈವ್?', shopping: 'ಶಾಪಿಂಗ್?', talk: 'ದೀರ್ಘ ಮಾತುಕತೆ?' }],
    joined: ['{name} ನಿಮ್ಮೊಂದಿಗೆ ಸೇರಿದರು', { none: '{what}, ಒಟ್ಟಿಗೆ' }],
    sos: ['SOS: {name} ಅವರಿಗೆ ಸಹಾಯ ಬೇಕು', { place: 'ಎಲ್ಲಿದ್ದಾರೆ ಎಂದು ನೋಡಲು ಟ್ಯಾಪ್ ಮಾಡಿ', none: 'ದಯವಿಟ್ಟು ಈಗಲೇ ಕರೆ ಮಾಡಿ' }],
    around: ['ನೀವು ಮತ್ತು {name} ಇಬ್ಬರೂ ಹೌದು ಎಂದಿರಿ', { none: 'ಹಾಯ್ ಹೇಳಿ' }],
  },
};

/** pushText('hi', 'knock', 'quick', { name }) => { title, body } */
const pushText = (language, kind, variant, values = {}) => {
  const [title, bodies] = (TEXT[language] || TEXT.en)[kind];
  const fill = (text) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '');
  return { title: fill(title), body: fill(bodies[variant] || bodies.none || '') };
};

module.exports = { pushText, TEXT };
