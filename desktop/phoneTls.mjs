import { generateKeyPair, randomBytes, X509Certificate } from 'node:crypto';
import { promisify } from 'node:util';
import forge from 'node-forge';

// Each listening session gets its own key. Nothing is installed in the system trust store.
export async function phoneTls(ip) {
  const {privateKey,publicKey}=await promisify(generateKeyPair)('rsa',{
    modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},
    privateKeyEncoding:{type:'pkcs8',format:'pem'}
  });
  const cert=forge.pki.createCertificate();
  cert.publicKey=forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber='01'+randomBytes(15).toString('hex');
  cert.validity.notBefore=new Date(Date.now()-60000);
  cert.validity.notAfter=new Date(Date.now()+9*3600000);
  cert.setSubject([{name:'commonName',value:'Neko '+ip}]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([
    {name:'basicConstraints',cA:false,critical:true},
    {name:'keyUsage',digitalSignature:true,keyEncipherment:true},
    {name:'extKeyUsage',serverAuth:true},
    {name:'subjectAltName',altNames:[{type:7,ip}]}
  ]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey),forge.md.sha256.create());
  const pem=forge.pki.certificateToPem(cert);
  return {key:privateKey,cert:pem,fingerprint:new X509Certificate(pem).fingerprint256};
}
