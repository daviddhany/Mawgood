package expo.modules.hadirdevicekey

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

private const val KEYSTORE = "AndroidKeyStore"
private const val ALIAS = "hadir.device.key.v1"

class DeviceKeyException(message: String, cause: Throwable? = null) : CodedException("ERR_DEVICE_KEY", message, cause)

/**
 * Hadir's device identity on Android: an ECDSA P-256 key generated inside Android Keystore
 * (StrongBox when the phone has it, otherwise the TEE where available). The private key is
 * non-exportable: it never reaches JavaScript, the network or app storage; only signatures leave.
 * No biometric prompt is required, so phones without fingerprint/face unlock still work.
 */
class HadirDeviceKeyModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("HadirDeviceKey")

    AsyncFunction("generateDeviceKeyPair") {
      if (!keyStore().containsAlias(ALIAS)) generate()
      describe()
    }

    AsyncFunction("getDevicePublicKey") {
      if (keyStore().containsAlias(ALIAS)) describe() else null
    }

    // Signs the UTF-8 bytes of the canonical request with SHA256withECDSA; returns a base64 DER signature.
    AsyncFunction("signChallenge") { message: String ->
      val key = privateKey() ?: throw DeviceKeyException("No device key on this phone")
      try {
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(key)
        sig.update(message.toByteArray(Charsets.UTF_8))
        Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
      } catch (e: Exception) {
        throw DeviceKeyException("Signing failed", e)
      }
    }

    AsyncFunction("deleteDevicePrivateKey") {
      val ks = keyStore()
      if (ks.containsAlias(ALIAS)) ks.deleteEntry(ALIAS)
      true
    }
  }

  private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun privateKey(): PrivateKey? = keyStore().getKey(ALIAS, null) as? PrivateKey

  private fun spec(strongBox: Boolean): KeyGenParameterSpec {
    val builder = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .setUserAuthenticationRequired(false)
    if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) builder.setIsStrongBoxBacked(true)
    return builder.build()
  }

  private fun generate() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      try {
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply { initialize(spec(true)) }.generateKeyPair()
        return
      } catch (e: Exception) {
        // StrongBoxUnavailableException (or a vendor quirk): fall back to the regular keystore.
        try { keyStore().deleteEntry(ALIAS) } catch (_: Exception) {}
      }
    }
    try {
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply { initialize(spec(false)) }.generateKeyPair()
    } catch (e: Exception) {
      throw DeviceKeyException("Could not create the device key", e)
    }
  }

  private fun hardwareBacked(key: PrivateKey): Boolean = try {
    val info = KeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT || info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
    } else {
      @Suppress("DEPRECATION")
      info.isInsideSecureHardware
    }
  } catch (e: Exception) {
    false
  }

  private fun describe(): Map<String, Any> {
    val ks = keyStore()
    val cert = ks.getCertificate(ALIAS) ?: throw DeviceKeyException("Device key is missing its public half")
    val key = privateKey() ?: throw DeviceKeyException("No device key on this phone")
    return mapOf(
      // X.509 SubjectPublicKeyInfo (DER), base64.
      "publicKey" to Base64.encodeToString(cert.publicKey.encoded, Base64.NO_WRAP),
      "algorithm" to "ES256",
      "hardwareBacked" to hardwareBacked(key),
    )
  }
}
