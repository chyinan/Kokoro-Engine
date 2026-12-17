//! One manifest for the build cache and the installed Steam files.
use sha2::{Digest, Sha256};
use std::io::{self, Read};

pub struct Asset {
    pub name: &'static str,
    size: u64,
    digest: &'static str,
}

pub const MODEL: Asset = Asset {
    name: "model_quantized.onnx",
    size: 268_430_796,
    digest: "6f809f6975a76be2a660032868268cd41e6c0f6e13ad794a18d63279ba9070ec",
};
pub const TOKENIZER: Asset = Asset {
    name: "tokenizer.json",
    size: 34_363_287,
    digest: "aebee76d0312011b0d73b08a255d4d11d25c83e9639324870c7b916ea102e13e",
};

impl Asset {
    pub fn read_verified(&self, reader: impl Read) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(self.size as usize);
        reader.take(self.size + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != self.size || format!("{:x}", Sha256::digest(&bytes)) != self.digest
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Invalid {}", self.name),
            ));
        }
        Ok(bytes)
    }
}
