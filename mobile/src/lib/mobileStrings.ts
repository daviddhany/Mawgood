// Strings only the native app needs. Everything else comes from the web app's dictionaries.
export const mobileEn: Record<string, string> = {
  'mobile.server': 'Server: {url}',
  'mobile.adminOnWeb': 'Admin tools are on the web app. This app is for clocking in and out.',
  'mobile.enrollOnWeb': 'Your role needs two-step verification. Set it up once on the web app ({url}), then sign in here.',
  'mobile.cameraPermissionTitle': 'Camera needed',
  'mobile.cameraPermissionBody': 'Hadir uses the camera to read the workplace code and take your selfie. Nothing is recorded until you scan.',
  'mobile.allowCamera': 'Allow camera',
  'mobile.openSettings': 'Open settings',
  'mobile.cameraBlockedBody': 'Camera access was turned off for Hadir. Turn it on in your phone settings, then come back.',
  'mobile.locationTitle': 'Location check',
  'mobile.locationDenied': 'Location was not shared, so this scan may be sent for review.',
  'mobile.aimAtCode': 'Point the camera at the code on the workplace screen.',
  'mobile.preparing': 'Preparing photo…',
  'mobile.tryOnWebHelp': 'If the camera keeps failing, report a problem from the Help tab.',
};

export const mobileAr: Record<string, string> = {
  'mobile.server': 'الخادم: {url}',
  'mobile.adminOnWeb': 'أدوات المسؤول متاحة في تطبيق الويب. هذا التطبيق لتسجيل الحضور والانصراف.',
  'mobile.enrollOnWeb': 'يتطلب دورك التحقق بخطوتين. أعدّه مرة واحدة في تطبيق الويب ({url})، ثم سجّل الدخول هنا.',
  'mobile.cameraPermissionTitle': 'الكاميرا مطلوبة',
  'mobile.cameraPermissionBody': 'يستخدم حاضر الكاميرا لقراءة رمز مكان العمل والتقاط صورتك. لا يُسجَّل شيء حتى تمسح الرمز.',
  'mobile.allowCamera': 'السماح بالكاميرا',
  'mobile.openSettings': 'فتح الإعدادات',
  'mobile.cameraBlockedBody': 'تم إيقاف وصول حاضر إلى الكاميرا. فعّله من إعدادات الهاتف ثم عُد.',
  'mobile.locationTitle': 'التحقق من الموقع',
  'mobile.locationDenied': 'لم تتم مشاركة الموقع، لذا قد يُحال هذا التسجيل للمراجعة.',
  'mobile.aimAtCode': 'وجّه الكاميرا نحو الرمز على شاشة مكان العمل.',
  'mobile.preparing': 'جارٍ تجهيز الصورة…',
  'mobile.tryOnWebHelp': 'إذا استمر تعطل الكاميرا، أبلغ عن مشكلة من تبويب المساعدة.',
};
