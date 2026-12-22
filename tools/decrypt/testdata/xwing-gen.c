// Makes testdata/xwing.json (docs/CRYPTO.md section 3, version 3). Run with libsodium 1.0.22 or newer:
//   cc -I/opt/homebrew/include xwing-gen.c -L/opt/homebrew/lib -lsodium -o /tmp/xwing-gen && /tmp/xwing-gen > xwing.json
// The keys, seeds and nonces are fixed patterns so the output is the same every time; never use them for real data.

#include <sodium.h>
#include <stdio.h>
#include <string.h>
static void hex(const char*k,const unsigned char*b,size_t n,int last){char o[8192];sodium_bin2hex(o,sizeof o,b,n);printf("  \"%s\": \"%s\"%s\n",k,o,last?"":",");}
static void b64(const char*k,const unsigned char*b,size_t n,int last){char o[8192];sodium_bin2base64(o,sizeof o,b,n,sodium_base64_VARIANT_URLSAFE_NO_PADDING);printf("  \"%s\": \"%s\"%s\n",k,o,last?"":",");}
static void det(unsigned char*b,size_t n,unsigned char tag){for(size_t i=0;i<n;i++)b[i]=(unsigned char)(tag+i*7);}
/* 0x03 || ct || nonce || AEAD(pt, ad=label, key=KDF(ss,"SEALEDV3",1)) */
static size_t seal3(unsigned char*out,const unsigned char*pt,size_t ptl,const char*label,const unsigned char*pk,const unsigned char*eseed,const unsigned char*nonce,unsigned char*ct_out,unsigned char*ss_out){
  unsigned char ss[32],key[32];
  out[0]=3;
  if(crypto_kem_xwing_enc_deterministic(out+1,ss,pk,eseed)!=0) return 0;
  crypto_kdf_derive_from_key(key,32,1,"SEALEDV3",ss);
  memcpy(out+1+1120,nonce,24);
  unsigned long long cl;
  crypto_aead_xchacha20poly1305_ietf_encrypt(out+1+1120+24,&cl,pt,ptl,(const unsigned char*)label,strlen(label),NULL,nonce,key);
  if(ct_out)memcpy(ct_out,out+1,1120); if(ss_out)memcpy(ss_out,ss,32);
  return 1+1120+24+cl;
}
int main(void){
  if(sodium_init()<0)return 1;
  unsigned char master[32],seed[32],pk[1216],sk[32],eseed[64],eseed2[64],nonce[24],nonce2[24],ss[32],ct[1120];
  det(master,32,0x11); det(eseed,64,0x22); det(nonce,24,0x33); det(eseed2,64,0x44); det(nonce2,24,0x55);
  crypto_kdf_derive_from_key(seed,32,1,"KEMSEED1",master);
  crypto_kem_xwing_seed_keypair(pk,sk,seed);
  unsigned char itemid[16],itemkey[32]; det(itemid,16,0x5e); det(itemkey,32,0x66);
  unsigned char pt[48]; memcpy(pt,itemkey,32); memcpy(pt+32,itemid,16);
  unsigned char w[2000]; size_t wl=seal3(w,pt,48,"sealed/item",pk,eseed,nonce,ct,ss);
  unsigned char ss2[32]; if(crypto_kem_xwing_dec(ss2,ct,sk)!=0||memcmp(ss,ss2,32))return 2;
  const char*json="{\"v\":1,\"l\":[\"beach\",\"dog\"]}";
  unsigned char ipt[16+1024]; memcpy(ipt,itemid,16); size_t jl=strlen(json); memcpy(ipt+16,json,jl); size_t padded;
  if(sodium_pad(&padded,ipt+16,jl,512,1024)!=0)return 3;
  unsigned char w2[3000]; size_t w2l=seal3(w2,ipt,16+padded,"sealed/index",pk,eseed2,nonce2,NULL,NULL);
  printf("{\n  \"comment\": \"Version 3 sealed blobs (docs/CRYPTO.md section 3). Generated with libsodium %s.\",\n",sodium_version_string());
  hex("master_key",master,32,0); hex("kem_seed",seed,32,0); hex("kem_sk",sk,32,0); b64("kem_pubkey",pk,1216,0);
  hex("kem_enc_seed",eseed,64,0); hex("kem_ct",ct,1120,0); hex("kem_ss",ss,32,0);
  hex("item_id",itemid,16,0); hex("item_key",itemkey,32,0); hex("item_nonce",nonce,24,0); b64("wrapped_item_key",w,wl,0);
  printf("  \"index_json\": \"%s\",\n","{\\\"v\\\":1,\\\"l\\\":[\\\"beach\\\",\\\"dog\\\"]}");
  hex("index_enc_seed",eseed2,64,0); hex("index_nonce",nonce2,24,0); b64("index_entry",w2,w2l,1);
  printf("}\n"); return 0;}
