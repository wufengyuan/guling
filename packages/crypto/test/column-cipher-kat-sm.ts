// Frozen alg 2 known-answer vectors for the column cipher (spec 021 AC9): same synthetic DEK, nonces and bindings as
// column-cipher-kat.ts, HKDF-SM3 derivations and aead2. The KCV was cross-checked with `openssl kdf -kdfopt digest:SM3 HKDF`
// (OpenSSL 3.5). Frozen: editing this file fails column-cipher.test.ts.
export const COLUMN_CIPHER_KAT_SM = {
  "dek": "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "tenantId": "00000000-0000-4000-8000-000000000001",
  "sessionId": "00000000-0000-4000-8000-0000000000aa",
  "kcv": "31d0c0758c471c7e5cbe952007d65897e34642edd25be5ca0b17791f70837033",
  "derived": {
    "tenant": "a95718be8cb4ce3013c29584dad78b68fbdc9296a0954438cbdf7c32113aa250",
    "session": "f6bc8be76c0c8bf44b8a4d4f75eb5bec3bf3b4253c24526c78e865f2cf4d78dd",
    "handles": "23f6d32ed396351b3c1767533322dba01604787a455bf2cd28d98105084755ce"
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
      "ciphertext": "010200000001000102030405060708090a0b1cbdd163377ff32d7adb3e473f5487e08266a7cca2596ac42813f6f0bd16ac78a1d906569f828d8d14ca54da2d35efa80036412d9781b3"
    },
    {
      "info": "guling-col-v1/tenant",
      "dekVersion": 2,
      "table": "space_grants",
      "column": "reason",
      "rowKey": "00000000-0000-4000-8000-0000000000bb",
      "plaintextHex": "e59088e68890e794b3e8afb7e79086e794b1efbc8ce4bb85e794a8e4ba8ee6b58be8af95",
      "nonce": "ffeeddccbbaa998877665544",
      "ciphertext": "010200000002ffeeddccbbaa9988776655449a0ac554794375c35302928af0a6fec28b3e277f1a7d910dea071068e4fd1ddc13973c4d61305f7199b8588e455ea8b5914b98b8bbf9fc8947e1326e529f17bccdf81e91"
    },
    {
      "info": "guling-handles-v1/seal",
      "dekVersion": 1,
      "table": "entity_handles",
      "column": "sealed",
      "rowKey": "h_abcdefghijklmnopqrst:synth:patient",
      "plaintextHex": "53594e30303030303031",
      "nonce": "0f0e0d0c0b0a090807060504",
      "ciphertext": "0102000000010f0e0d0c0b0a09080706050479fa7ac4da570ba1ee8812fc5ae42833e4ef7f7230d3a72fabeb3adf587191251ef48054db6de88bfad5"
    },
    {
      "info": "guling-col-v1/session/00000000-0000-4000-8000-0000000000aa",
      "dekVersion": 1,
      "table": "sessions",
      "column": "title",
      "rowKey": "00000000-0000-4000-8000-0000000000aa",
      "plaintextHex": "",
      "nonce": "111111111111111111111111",
      "ciphertext": "0102000000011111111111111111111111119900d4064407ad7db5409bf34f6be756563f9388880c96fd5eaa7bb8bcad5cbe"
    }
  ]
} as const;
