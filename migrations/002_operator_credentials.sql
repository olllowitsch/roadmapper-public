CREATE TABLE public.operator_credentials (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    salt bytea NOT NULL CHECK (octet_length(salt) = 16),
    scrypt_hash bytea NOT NULL CHECK (octet_length(scrypt_hash) = 64)
);
