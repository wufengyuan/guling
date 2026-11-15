// Frozen known-answer vectors for the column cipher (spec 020 AC1). Synthetic DEK (bytes 0x00..0x1f), fixed nonces and
// synthetic bindings only. Frozen once the derivations were final: editing this file fails column-cipher.test.ts.
// The KCV was cross-checked with `openssl kdf HKDF` (OpenSSL 3.5).
export const COLUMN_CIPHER_KAT = {
  "dek": "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "tenantId": "00000000-0000-4000-8000-000000000001",
  "sessionId": "00000000-0000-4000-8000-0000000000aa",
  "kcv": "3551c84aa6b619ae4380825e8924352051db2c0ae80670fb1678bfab927e4fb1",
  "derived": {
    "tenant": "986690b8c30407c2dfb29755893cffd47ef1faec5564acb6b4f0b031a8030449",
    "session": "12653d844adb7cc8aa40519fcc5538fc4fe578fedc0aba07902e5f2e1babebfd",
    "handles": "bb8959b02e0bdcd674d0040532d3456f50298d2e46ea111006710bde084d1f85"
  },
  "ciphertexts": [
    {
      "info": "guling-col-v1/session/00000000-0000-4000-8000-0000000000aa",
      "dekVersion": 1,
      "table": "session_events",
      "column": "payload",
      "rowKey": "00000000-0000-4000-8000-0000000000aa:7",
      "plaintextHex": "7b2274657874223a22e59088e68890e4ba8be4bbb6227d",
      "nonce": "000102030405060708090a0b",
      "ciphertext": "010100000001000102030405060708090a0baf0dc0e2c083c9b6a1eca02c5f8533e25358ff17b2d43dda4902d882fd7694fd3e80caab6561e3"
    },
    {
      "info": "guling-col-v1/tenant",
      "dekVersion": 2,
      "table": "space_grants",
      "column": "reason",
      "rowKey": "00000000-0000-4000-8000-0000000000bb",
      "plaintextHex": "e59088e68890e794b3e8afb7e79086e794b1efbc8ce4bb85e794a8e4ba8ee6b58be8af95",
      "nonce": "ffeeddccbbaa998877665544",
      "ciphertext": "010100000002ffeeddccbbaa9988776655449a59d6cc842076d471b1751f702338f9b9118ba38cf5c61a32dd2b941fc2eb3be3a0c9bf84189ca9801f3310e4785c0846c28717"
    },
    {
      "info": "guling-handles-v1/seal",
      "dekVersion": 1,
      "table": "entity_handles",
      "column": "sealed",
      "rowKey": "h_abcdefghijklmnopqrst:synth:patient",
      "plaintextHex": "53594e3030303030303031",
      "nonce": "0f0e0d0c0b0a090807060504",
      "ciphertext": "0101000000010f0e0d0c0b0a090807060504e7ef55c7ad5ae46404c5fab50c7e9febb20e2e95170ce573f61d21"
    },
    {
      "info": "guling-col-v1/session/00000000-0000-4000-8000-0000000000aa",
      "dekVersion": 1,
      "table": "sessions",
      "column": "title",
      "rowKey": "00000000-0000-4000-8000-0000000000aa",
      "plaintextHex": "",
      "nonce": "111111111111111111111111",
      "ciphertext": "01010000000111111111111111111111111169c9d72576d3d2080890596996b53f54"
    }
  ]
} as const;
