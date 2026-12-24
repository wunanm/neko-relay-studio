"""Offline extractor. No archive entry is ever used as a filesystem destination."""
import os,sys,json,re,pathlib,io,zipfile,tarfile,stat,struct,subprocess,shutil,math
from pathlib import Path
runtime=Path(__file__).resolve().parents[2]/'.relay/runtime'
sys.path.insert(0,str(runtime))
os.environ.update(HF_HUB_OFFLINE='1',OMP_NUM_THREADS='2',OPENBLAS_NUM_THREADS='1')
sys.stdout.reconfigure(encoding='utf-8');sys.stdin.reconfigure(encoding='utf-8');sys.stderr.reconfigure(encoding='utf-8')
root=Path.cwd()
source=root/'input'
opts=json.loads(sys.stdin.readline())
ext=opts['ext']
items=[]
pics=[]
notes=[]
left=4_000_000
limit=5000
seen=set()
expanded=0
image_ext='jpg jpeg png gif webp bmp heic heif tif tiff'.split()
code_ext=set('txt md mdx rst csv tsv sql xml yaml yml json jsonl ndjson log ini cfg conf toml html htm css scss sass less js ts mjs cjs jsx tsx vue svelte py pyw pyi java kt gradle go rs php cpp c cc h hpp cs lua rb dart swift sh bat cmd ps1 r tex ipynb dockerfile properties graphql proto srt vtt asm gd glsl zig scala pl csproj sln'.split())
def put(name,text):
 global left
 if not text or left<=0:return
 s=text.strip()
 if not s:return
 if re.search(r'-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{20,}|(?:api[_-]?key|password|secret|token)\s*[:=]\s*["\x27]?[^\s"\x27]{12,}|Bearer\s+[\w.-]{16,}',s,re.I):
  notes.append('跳过疑似凭据 '+name[:90]);return
 n=min(left,160000)
 if len(s)>n:notes.append('部分截取 '+name[:90])
 items.append([name,s[:n]])
 left-=min(n,len(s))
def safe(name,size,link=False):
 global expanded
 path=name.replace('\\','/').rstrip('/')
 while path.startswith('./'):path=path[2:]
 parts=path.split('/')
 if link or not path or len(path)>512 or any(p in ('','.','..') or ':' in p or re.search(r'[\x00-\x1f]',p) for p in parts):
  raise ValueError('文件包含不安全路径或链接')
 if path in seen:raise ValueError('文件包路径重复')
 seen.add(path);expanded+=size
 if len(seen)>limit or size<0 or expanded>min(2*1024**3,source.stat().st_size*200+1048576):raise ValueError('文件包条目或展开大小超限')
 return path
def textfile(path):
 parts=path.lower().split('/')
 if any(p.startswith('.') or p in ('node_modules','dist','build','venv','__pycache__','target','vendor','coverage','secrets','credentials') for p in parts):return False
 name=parts[-1]
 return not re.search(r'(^|[._-])(secret|credential|password|token)s?([._-]|$)|lock\.json$|\.min\.js$',name) and (name.rsplit('.',1)[-1] in code_ext or name in ('makefile','readme','license','dockerfile'))
def decode(data):
 for enc in (('utf-16',) if data.startswith((b'\xff\xfe',b'\xfe\xff')) else ('utf-8-sig','gb18030')):
  try:
   s=data.decode(enc)
   if '\0' not in s:return s
  except UnicodeError:pass
 return ''
def code(path,f):
 if not textfile(path) or not left:return
 data=f.read(min(2000000,left*4)+1)
 text=decode(data) or decode(data[:-1]) or decode(data[:-2]) or decode(data[:-3])
 if len(data)>2000000:notes.append('文件截取 '+path[:100])
 if re.search(r'-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{20,}|Bearer\s+[\w.-]{16,}',text,re.I):notes.append('跳过疑似凭据 '+path[:90]);return
 for i in range(0,len(text),160000):
  put(path if not i else path+' · 字符 '+str(i+1),text[i:i+160000])
def archive():
 if ext=='folder':
  with source.open('rb') as f:
   entries=json.loads(f.readline(3000000))
   for name,size in entries:
    p=safe(name,size)
    end=f.tell()+size
    if end>source.stat().st_size:raise ValueError('文件夹数据不完整')
    if textfile(p):code(p,io.BytesIO(f.read(min(size,160004))))
    f.seek(end)
 elif ext=='zip':
  with zipfile.ZipFile(source) as z:
   for e in z.infolist():
    if e.flag_bits&1:raise ValueError('暂不读取加密文件')
    p=safe(e.filename,e.file_size,stat.S_ISLNK(e.external_attr>>16))
    if not e.is_dir() and textfile(p):
     with z.open(e) as f:code(p,f)
 elif ext in ('tar','tgz','gz') and tarfile.is_tarfile(source):
  with tarfile.open(source) as t:
   for e in t:
    if e.isdir() and e.name=='.':continue
    p=safe(e.name,e.size,not (e.isfile() or e.isdir()))
    if e.isfile() and textfile(p):
     with t.extractfile(e) as f:code(p,f)
 else:
  exe=shutil.which('7z') or r'C:\Program Files\7-Zip\7z.exe'
  def call(args):
   return subprocess.run([exe,*args],stdin=subprocess.DEVNULL,stderr=subprocess.DEVNULL,stdout=subprocess.PIPE,check=True,timeout=45).stdout
  listing=call(['l','-slt','-ba','-sccUTF-8','-p-','input']).decode('utf8')
  for entry in re.split(r'\r?\n\r?\n',listing.strip()):
   d=dict(row.split(' = ',1) for row in entry.splitlines() if ' = ' in row)
   n=int(d['Size']);p=safe(d['Path'],n,any(d.get(k) for k in ('Symbolic Link','Hard Link')) or d.get('Encrypted')=='+')
   if textfile(p) and n<=4_000_000 and left and not p.startswith(('@','-')):
    with subprocess.Popen([exe,'x','-so','-p-','-spd','input',p],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL) as proc:
     try:code(p,proc.stdout)
     finally:proc.kill()
 if len(items)<len(seen):notes.append('已过滤目录、二进制、依赖或超出预算的条目')
def image(im,label):
 from PIL import ImageOps
 if len(pics)>=20:return
 if im.width*im.height>60000000:raise ValueError('图片像素过大')
 im=ImageOps.exif_transpose(im)
 im.thumbnail((2048,2048))
 name=str(len(pics))+'.png'
 im.convert('RGB').save(name,optimize=False)
 pics.append([name,label])
ocr_engine=None
def ocr(filename):
 global ocr_engine
 if ocr_engine is None:
  from rapidocr_onnxruntime import RapidOCR
  ocr_engine=RapidOCR(intra_op_num_threads=2,inter_op_num_threads=1)
 result,_=ocr_engine(str(filename))
 return '\n'.join(line[1] for line in (result or []))
def pdf():
 import pymupdf
 from PIL import Image
 with pymupdf.open(source,filetype='pdf') as doc:
  if doc.needs_pass:raise ValueError('PDF 已加密')
  start=opts.get('page',1)-1
  for idx in range(start,min(start+500,len(doc))):
   if left<=0:break
   page=doc[idx];s=page.get_text(sort=True);label=f'第 {idx+1} 页'
   if not s.strip() or (opts.get('visual') and len(pics)<8):
    if len(pics)<8:
     pix=page.get_pixmap(matrix=pymupdf.Matrix(1600/max(page.rect.width,page.rect.height),1600/max(page.rect.width,page.rect.height)),colorspace=pymupdf.csRGB)
     image(Image.frombytes('RGB',(pix.width,pix.height),pix.samples),label)
     if not s.strip():s=ocr(pics[-1][0])
    elif not s.strip():notes.append('扫描页最多 8 页，请调整起始页')
   put(label,s)
  notes.append('PDF 共 '+str(len(doc))+' 页')
def office():
 from defusedxml import ElementTree as ET
 with zipfile.ZipFile(source) as z:
  for e in z.infolist():safe(e.filename,e.file_size,stat.S_ISLNK(e.external_attr>>16))
  names=sorted(z.namelist(),key=lambda p:re.sub(r'\d+',lambda m:m[0].zfill(8),p))
  for name in names:
   if re.fullmatch(r'word/(document|comments|footnotes|header\d+|footer\d+)\.xml|ppt/(slides/slide|notesSlides/notesSlide)\d+\.xml',name):
    if z.getinfo(name).file_size>32000000:raise ValueError('Office XML 过大')
    tree=ET.fromstring(z.read(name))
    def tag(n):return n.tag.rsplit('}',1)[-1]
    lines=[''.join(t.text or '' for t in p.iter() if tag(t)=='t') for p in tree.iter() if tag(p)=='p']
    put(name,'\n'.join(lines))
   if '/media/' in name and len(pics)<8 and name.split('.')[-1].lower() in image_ext and z.getinfo(name).file_size<=50000000:
    from PIL import Image
    try:image(Image.open(io.BytesIO(z.read(name))),name)
    except Exception:notes.append('未读取内嵌图 '+name)
def sheets():
 from python_calamine import CalamineWorkbook
 if zipfile.is_zipfile(source):
  with zipfile.ZipFile(source) as z:
   for e in z.infolist():safe(e.filename,e.file_size)
 with CalamineWorkbook.from_path(str(source)) as book:
  for name in book.sheet_names[:100]:
   sh=book.get_sheet_by_name(name)
   if sh.width*sh.height>5000000:notes.append('表格过大 '+name);continue
   rows=[];size=0
   for i,row in enumerate(sh.iter_rows()):
    line=str(i+1)+'\t'+'\t'.join(str(x) for x in row)
    rows.append(line);size+=len(line)
    if size>160000:break
   put(name,'\n'.join(rows))
 if ext in ('xlsx','xlsm'):
  from defusedxml import ElementTree as ET
  with zipfile.ZipFile(source) as z:
   for name in z.namelist():
    if re.fullmatch(r'xl/worksheets/sheet\d+.xml',name) and z.getinfo(name).file_size<16000000:
     formulas=[]
     for c in ET.fromstring(z.read(name)).iterfind('.//{*}c'):
      f=c.find('{*}f')
      if f is not None and f.text:formulas.append(c.get('r','')+' ='+f.text)
     put(name+' 公式','\n'.join(formulas))
def legacy():
 import olefile
 with olefile.OleFileIO(str(source)) as doc:
  name='WordDocument' if ext=='doc' else 'PowerPoint Document'
  raw=doc.openstream(name).read(16000000)
  if ext=='doc':
   try:
    flags=struct.unpack_from('<H',raw,10)[0]
    if flags&0x100:raise ValueError('无法解析加密 Word')
    table=doc.openstream('1Table' if flags&512 else '0Table').read(32000000)
    offset,length=struct.unpack_from('<II',raw,0x1a2)
    clx=table[offset:offset+length]
    pos=0
    while clx[pos]==1:pos+=3+struct.unpack_from('<H',clx,pos+1)[0]
    if clx[pos]!=2:raise IndexError()
    count=(struct.unpack_from('<I',clx,pos+1)[0]-4)//12
    if not 0<count<=100000:raise IndexError()
    pos+=5
    chunks=[];total=0
    for i in range(count):
     a,b=struct.unpack_from('<II',clx,pos+i*4)
     address=struct.unpack_from('<I',clx,pos+4*(count+1)+i*8+2)[0]
     single=bool(address&0x40000000)
     n=(b-a)*(1 if single else 2);total+=n
     if n<0 or total>16000000:raise IndexError()
     start=(address&0x3fffffff)//(2 if single else 1)
     chunks.append(raw[start:start+n].decode('cp1252' if single else 'utf-16le','replace'))
    text=''.join(chunks).replace('\r','\n').replace('\x07','\t')
    if text.strip():
     put('Word 正文',text);notes.append('按 Word 文本片段表读取');return
   except (IndexError,struct.error,OSError):pass
  else:
   strings=[];distinct=set()
   def records(start,end,depth):
    if depth>24:return
    while start+8<=end:
     ver,kind,size=struct.unpack_from('<HHI',raw,start)
     start+=8;stop=start+size
     if stop>end:break
     if ver&15==15:records(start,stop,depth+1)
     elif kind in (4000,4008):
      s=raw[start:stop].decode('utf-16le' if kind==4000 else 'cp1252','replace').strip()
      if s and s not in distinct:strings.append(s);distinct.add(s)
     start=stop
   records(0,len(raw),0)
   if strings:
    put('PPT 文本记录','\n'.join(strings));notes.append('按文本记录提取，可能包含母版或旧版本');return
  for i in (0,1):
   put(name+str(i),'\n'.join(re.findall(r'[\u4e00-\u9fff\u3000-\u303f\x20-\x7e，。！？]{5,}',raw[i:].decode('utf-16le','ignore'))))
  put(name+' ASCII','\n'.join(re.findall(r'[\x20-\x7e]{8,}',raw.decode('latin1'))))
  notes.append('旧版二进制 Office 仅提取可读片段，建议转换为 DOCX / PPTX')
def audiovisual():
 import imageio_ffmpeg
 ff=imageio_ffmpeg.get_ffmpeg_exe()
 start=opts.get('start',0);duration=opts.get('duration',120)
 cmd=[ff,'-nostdin','-loglevel','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,flac,ogg,aac','-ss',str(start),'-i','input','-t',str(duration)]
 def run(*args):
  return subprocess.run(cmd+list(args),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=100).returncode==0
 if ext in ['mp4','mov','mkv','webm','avi']:
  from PIL import Image
  interval=max(opts.get('interval',10),math.ceil(duration/20))
  if opts.get('scene'):
   # Keep ten slots for regular coverage, including sections without scene changes.
   args=cmd.copy();args[args.index('error')]='info'
   try:
    p=subprocess.run(args+['-an','-vf',"scale=960:540:force_original_aspect_ratio=decrease,select='gt(scene,0.28)',showinfo",'-fps_mode','vfr','-frames:v','10','scene%d.jpg'],stderr=subprocess.PIPE,stdout=subprocess.DEVNULL,timeout=100)
    stamps=re.findall(rb'pts_time:\s*([\d.]+)',p.stderr)
    for i,t in enumerate(stamps[:10],1):
     if Path(f'scene{i}.jpg').is_file():image(Image.open(f'scene{i}.jpg'),f'转场 {start+float(t):.2f} 秒')
   except (subprocess.TimeoutExpired,ValueError):notes.append('转场检测失败，使用等间隔采样')
   interval=max(interval,math.ceil(duration/(20-len(pics))))
  notes.append(f'定时帧间隔 {interval} 秒')
  if run('-an','-vf',f"fps=1/{interval}:start_time=0:round=up,scale=960:540:force_original_aspect_ratio=decrease",'-frames:v','20','shot%d.jpg'):
   for i in range(1,21):
    if not Path(f'shot{i}.jpg').exists():break
    image(Image.open(f'shot{i}.jpg'),f'约 {start+(i-1)*interval} 秒')
  if opts.get('ocr'):
   for file,label in pics[:8]:put(label+' 画面文字',ocr(file))
  if run('-map','0:s:0','subs.srt'):put('字幕',Path('subs.srt').read_text(encoding='utf8',errors='replace'))
 if opts.get('speech',True) and run('-vn','-ac','1','-ar','16000','audio.wav'):
  from faster_whisper import WhisperModel
  model=WhisperModel(str(runtime/'speech'),device='cpu',compute_type='int8',cpu_threads=4,local_files_only=True)
  segments,_=model.transcribe('audio.wav',beam_size=1,vad_filter=True)
  put('转录','\n'.join(f'[{start+s.start:.1f}s] {s.text}' for s in segments))
 notes.append(f'采样区间 {start}–{start+duration} 秒，最多 20 帧，转录与帧时间为估计')
def main():
 if ext in image_ext:
  from PIL import Image
  if ext in ('heic','heif'):
   import pillow_heif
   pillow_heif.register_heif_opener()
  im=Image.open(source)
  if im.format not in ('PNG','JPEG','GIF','HEIF','WEBP','BMP','TIFF'):raise ValueError('图片格式不符')
  image(im,opts['name'])
  if opts.get('ocr'):put('图片文字',ocr(pics[0][0]))
 elif ext=='pdf':pdf()
 elif ext in ('docx','pptx'):office()
 elif ext in ('xls','xlsx','xlsm','xlsb','ods'):sheets()
 elif ext in ('doc','ppt'):legacy()
 elif ext=='rtf':
  from striprtf.striprtf import rtf_to_text
  put(opts['name'],rtf_to_text(source.read_bytes()[:2000000].decode('latin1'),errors='ignore'))
 elif ext in ('folder','zip','7z','rar','tar','gz','tgz'):archive()
 elif ext in 'mp4 mov mkv avi webm mp3 wav m4a flac ogg aac'.split():audiovisual()
 elif textfile(opts['name']):
  with source.open('rb') as f:code(opts['name'],f)
 if left<=0:notes.append('已达到本地索引字符上限')
 if not items and not pics:raise ValueError('没有可读取的内容，请检查格式、时间区间或敏感字段')
 Path('index.json').write_text(json.dumps(items,ensure_ascii=False),encoding='utf8')
 print(json.dumps(dict(pics=pics,entries=len(items),chars=sum(len(s) for _,s in items),notes=notes[:8])))
try:main()
except Exception as e:
 print(type(e).__name__,str(e)[:200],file=sys.stderr)
 sys.exit(1)

