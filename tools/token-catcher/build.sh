#!/data/data/com.termux/files/usr/bin/bash
# 在 Termux 里构建 TokenCatcher.apk
# 依赖：pkg install aapt apksigner dx zipalign openjdk-17
set -e
cd "$(dirname "$0")"

[ -f android.jar ] || curl -sL -o android.jar \
  https://repo1.maven.org/maven2/com/google/android/android/4.1.1.4/android-4.1.1.4.jar

[ -f debug.keystore ] || keytool -genkeypair -keystore debug.keystore -alias mc \
  -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android \
  -dname "CN=MC, OU=Dev, O=MC, L=NA, ST=NA, C=CN"

rm -rf stubjar classes classes.dex base.apk aligned.apk TokenCatcher.apk
javac -source 8 -target 8 -d stubjar stub/android/webkit/JavascriptInterface.java 2>/dev/null || true
javac -source 8 -target 8 -nowarn -classpath android.jar:stubjar \
  -d classes src/com/mc/catcher/MainActivity.java 2>&1 | grep -v "warning\|bootstrap" || true
dx --dex --min-sdk-version=21 --output=classes.dex classes/
aapt package -f -M AndroidManifest.xml -I android.jar -F base.apk
aapt add base.apk classes.dex >/dev/null
zipalign -f 4 base.apk aligned.apk
apksigner sign --ks debug.keystore --ks-pass pass:android --key-pass pass:android \
  --out TokenCatcher.apk aligned.apk
echo "构建完成：$(ls -la TokenCatcher.apk | awk '{print $5}') 字节"
