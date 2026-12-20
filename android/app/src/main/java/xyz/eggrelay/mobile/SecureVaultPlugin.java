package xyz.eggrelay.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 基于 AndroidKeyStore (AES-256-GCM) 的私密凭据存储插件。
 * 仅在用户显式勾选「在本机加密记住密码」时使用，密钥永不离开硬件/系统 KeyStore。
 */
@CapacitorPlugin(name = "SecureVault")
public class SecureVaultPlugin extends Plugin {
    private static final String KEY_ALIAS = "egg_relay_mobile_vault_aes_v1";
    private static final String PREFS_NAME = "egg_relay_secure_vault_v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_IV_LEN = 12;
    private static final int GCM_TAG_BITS = 128;

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.SecretKeyEntry entry = (KeyStore.SecretKeyEntry) ks.getEntry(KEY_ALIAS, null);
            if (entry != null && entry.getSecretKey() != null) {
                return entry.getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void setSecret(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value");
        if (key == null || key.trim().isEmpty()) {
            call.reject("missing key");
            return;
        }
        if (value == null || value.isEmpty()) {
            prefs().edit().remove(key).apply();
            call.resolve(new JSObject().put("ok", true));
            return;
        }
        try {
            SecretKey sk = getOrCreateKey();
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, sk);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] combined = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, combined, 0, iv.length);
            System.arraycopy(ct, 0, combined, iv.length, ct.length);
            String b64 = Base64.encodeToString(combined, Base64.NO_WRAP);
            prefs().edit().putString(key, b64).apply();
            call.resolve(new JSObject().put("ok", true));
        } catch (Exception e) {
            call.reject("encrypt failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getSecret(PluginCall call) {
        String key = call.getString("key");
        if (key == null || key.trim().isEmpty()) {
            call.reject("missing key");
            return;
        }
        String b64 = prefs().getString(key, null);
        if (b64 == null || b64.isEmpty()) {
            call.resolve(new JSObject().put("value", ""));
            return;
        }
        try {
            byte[] combined = Base64.decode(b64, Base64.NO_WRAP);
            if (combined.length <= GCM_IV_LEN) {
                call.resolve(new JSObject().put("value", ""));
                return;
            }
            byte[] iv = new byte[GCM_IV_LEN];
            byte[] ct = new byte[combined.length - GCM_IV_LEN];
            System.arraycopy(combined, 0, iv, 0, GCM_IV_LEN);
            System.arraycopy(combined, GCM_IV_LEN, ct, 0, ct.length);
            SecretKey sk = getOrCreateKey();
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, sk, new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] pt = cipher.doFinal(ct);
            call.resolve(new JSObject().put("value", new String(pt, StandardCharsets.UTF_8)));
        } catch (Exception e) {
            // 密钥失效或数据损坏时直接清空该条目
            prefs().edit().remove(key).apply();
            call.resolve(new JSObject().put("value", ""));
        }
    }

    @PluginMethod
    public void removeSecret(PluginCall call) {
        String key = call.getString("key");
        if (key != null && !key.trim().isEmpty()) {
            prefs().edit().remove(key).apply();
        }
        call.resolve(new JSObject().put("ok", true));
    }

    @PluginMethod
    public void clearAll(PluginCall call) {
        prefs().edit().clear().apply();
        call.resolve(new JSObject().put("ok", true));
    }
}
