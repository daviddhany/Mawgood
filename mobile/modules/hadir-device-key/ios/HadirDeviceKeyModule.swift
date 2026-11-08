import CryptoKit
import ExpoModulesCore
import Foundation
import Security

private let keyTag = "com.daviddhany.hadir.devicekey.v1".data(using: .utf8)!

internal final class DeviceKeyException: Exception {
  private let why: String
  init(_ why: String) {
    self.why = why
    super.init()
  }
  override var reason: String { why }
}

/**
 * Hadir's device identity on iOS: an ECDSA P-256 key created inside the Secure Enclave where the
 * device has one, otherwise a non-extractable Keychain key. Both are "this device only" (never
 * synced to iCloud or restored from a backup onto another phone). The private key never reaches
 * JavaScript; only signatures leave. No Face ID / Touch ID prompt is required.
 */
public class HadirDeviceKeyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HadirDeviceKey")

    AsyncFunction("generateDeviceKeyPair") { () throws -> [String: Any] in
      if let key = loadKey() { return try describe(key) }
      return try describe(try createKey(secureEnclave: SecureEnclave.isAvailable))
    }

    AsyncFunction("getDevicePublicKey") { () throws -> [String: Any]? in
      guard let key = loadKey() else { return nil }
      return try describe(key)
    }

    // Signs the UTF-8 bytes with ECDSA-SHA256 (X9.62); returns a base64 DER signature.
    AsyncFunction("signChallenge") { (message: String) throws -> String in
      guard let key = loadKey() else { throw DeviceKeyException("No device key on this phone") }
      var error: Unmanaged<CFError>?
      guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data(message.utf8) as CFData, &error) as Data? else {
        throw DeviceKeyException("Signing failed")
      }
      return signature.base64EncodedString()
    }

    AsyncFunction("deleteDevicePrivateKey") { () -> Bool in
      let query: [String: Any] = [kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: keyTag]
      let status = SecItemDelete(query as CFDictionary)
      return status == errSecSuccess || status == errSecItemNotFound
    }
  }

  private func loadKey() -> SecKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: keyTag,
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnRef as String: true,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let found = item else { return nil }
    return (found as! SecKey)
  }

  private func createKey(secureEnclave: Bool) throws -> SecKey {
    var acError: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      secureEnclave ? [.privateKeyUsage] : [],
      &acError
    ) else {
      throw DeviceKeyException("Could not set up key protection")
    }
    var attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: keyTag,
        kSecAttrAccessControl as String: access,
        kSecAttrIsExtractable as String: false,
      ] as [String: Any],
    ]
    if secureEnclave { attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave }
    var error: Unmanaged<CFError>?
    if let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) { return key }
    // Some devices report a Secure Enclave but refuse the key: fall back to the Keychain.
    if secureEnclave { return try createKey(secureEnclave: false) }
    throw DeviceKeyException("Could not create the device key")
  }

  private func describe(_ key: SecKey) throws -> [String: Any] {
    guard let pub = SecKeyCopyPublicKey(key),
          let data = SecKeyCopyExternalRepresentation(pub, nil) as Data? else {
      throw DeviceKeyException("Could not read the public key")
    }
    let attrs = SecKeyCopyAttributes(key) as? [String: Any]
    let inEnclave = (attrs?[kSecAttrTokenID as String] as? String) == (kSecAttrTokenIDSecureEnclave as String)
    return [
      // Uncompressed X9.63 point (65 bytes), base64. The server wraps it as SPKI.
      "publicKey": data.base64EncodedString(),
      "algorithm": "ES256",
      "hardwareBacked": inEnclave,
    ]
  }
}
