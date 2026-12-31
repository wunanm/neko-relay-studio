// Native accelerator for small, authorized regular files. The host still owns
// policy, the receipt, Git invocation and publication. No original Git access.
#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <exception>
#include <iostream>
#include <map>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>
#include <zlib.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0a00
#include <windows.h>
#include <winternl.h>
#include <bcrypt.h>
#include <io.h>
#else
#include <dirent.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <linux/openat2.h>
#include <sys/syscall.h>
#include <openssl/evp.h>
#endif
#endif

// MSVC derives the identity of anonymous exception types from the absolute
// source path. Name these types so identical checkouts produce the same EXE.
namespace neko::workspace {
struct Unavailable {};
struct Unsupported {};
struct Changed {};
}  // namespace neko::workspace

namespace {
using neko::workspace::Changed;
using neko::workspace::Unavailable;
using neko::workspace::Unsupported;
using std::string;
using std::string_view;
using std::to_string;
using std::vector;
constexpr unsigned maxEntries = 16000, maxFile = 65536, maxTotal = 8 * 1024 * 1024;
void require(bool ok, const char* reason) {
  if (!ok) throw std::runtime_error(reason);
}
#ifdef _WIN32
using Root = HANDLE;
using std::wstring;
struct FD {
  HANDLE fd;
  explicit FD(HANDLE h) : fd(h) {}
  FD(const FD&) = delete;
  ~FD() {
    if (fd != INVALID_HANDLE_VALUE) CloseHandle(fd);
  }
  operator HANDLE() const {
    return fd;
  }
  void done() {
    auto old = fd;
    fd = INVALID_HANDLE_VALUE;
    require(CloseHandle(old) != 0, "close handle");
  }
};
wstring widen(string_view input) {
  require(!input.empty() && input.size() <= 65534, "path length");
  int n = static_cast<int>(input.size());
  int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), n, nullptr, 0);
  require(size > 0 && size < 32767, "path encoding");
  wstring out(size, L'\0');
  require(MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), n, out.data(), size) == size,
          "path encoding");
  std::replace(out.begin(), out.end(), L'/', L'\\');
  return out;
}
string narrow(std::wstring_view in) {
  require(in.size() && in.size() < 32768, "filename length");
  int n = static_cast<int>(in.size());
  int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, in.data(), n, nullptr, 0, nullptr, nullptr);
  require(size > 0, "filename encoding");
  string out(size, '\0');
  require(WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, in.data(), n, out.data(), size, nullptr,
                              nullptr) == size,
          "filename encoding");
  return out;
}
constexpr DWORD readDir = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE;
Root openRoot(const char* name) {
  auto path = widen(name);
  require(path.size() > 3 && path[1] == L':' && path[2] == L'\\', "root path");
  path = L"\\\\?\\" + path;
  FD f(CreateFileW(path.c_str(), readDir, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                   FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  BY_HANDLE_FILE_INFORMATION cur{};
  require(f.fd != INVALID_HANDLE_VALUE && GetFileInformationByHandle(f, &cur) &&
              (cur.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
              !(cur.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT),
          "root directory");
  std::vector<wchar_t> final(path.size() + 2);
  DWORD len = GetFinalPathNameByHandleW(f, final.data(), static_cast<DWORD>(final.size()),
                                        FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  require(len == path.size() && std::wstring_view(final.data(), len) == path, "redirected root");
  auto handle = f.fd;
  f.fd = INVALID_HANDLE_VALUE;
  return handle;
}
Root child(Root parent, const string& name, bool dir, bool create, bool hold = false) {
  auto wide = widen(name);
  UNICODE_STRING index{};
  index.Length = static_cast<USHORT>(wide.size() * sizeof(wchar_t));
  index.MaximumLength = index.Length;
  index.Buffer = wide.data();
  OBJECT_ATTRIBUTES oa{};
  constexpr ULONG noReparse = 0x00001000;  // OBJ_DONT_REPARSE
  InitializeObjectAttributes(&oa, &index, OBJ_CASE_INSENSITIVE | noReparse, parent, nullptr);
  IO_STATUS_BLOCK ios{};
  HANDLE handle = INVALID_HANDLE_VALUE;
  ACCESS_MASK access =
      dir ? readDir : FILE_READ_ATTRIBUTES | SYNCHRONIZE | (create ? FILE_WRITE_DATA : FILE_READ_DATA);
  // Never keep a source handle across passes. Windows editors that replace
  // by rename must be able to publish a new file between the two reads.
  ULONG share = dir ? FILE_SHARE_READ | FILE_SHARE_WRITE
                    : (create ? 0 : hold ? FILE_SHARE_READ : FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
  if (!dir && create && hold) access |= FILE_READ_DATA;
  ULONG options = (dir ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE) | FILE_SYNCHRONOUS_IO_NONALERT |
                  FILE_OPEN_REPARSE_POINT;
  auto status = NtCreateFile(&handle, access, &oa, &ios, nullptr, create ? FILE_ATTRIBUTE_NORMAL : 0, share,
                             create ? FILE_CREATE : FILE_OPEN, options, nullptr, 0);
  if (status < 0) {
    if (!create && static_cast<ULONG>(status) == 0xc0000043UL) throw Unavailable{};
    if (!create) throw Changed{};
    throw std::runtime_error("exclusive creation");
  }
  return handle;
}
bool ordinary(const BY_HANDLE_FILE_INFORMATION& info, bool dir) {
  return !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)) &&
         !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == dir && (dir || info.nNumberOfLinks == 1);
}
Root directory(Root parent, const string& name, bool create) {
  FD dir(child(parent, name, true, create));
  BY_HANDLE_FILE_INFORMATION info{};
  require(GetFileInformationByHandle(dir, &info) && ordinary(info, true), "directory");
  auto h = dir.fd;
  dir.fd = INVALID_HANDLE_VALUE;
  return h;
}
constexpr size_t maxPinned = 8192;
void createFile(Root root, const string& name, string_view data, int = 0600,
                std::unique_ptr<FD>* held = nullptr) {
  FD out(child(root, name, false, true, held != nullptr));
  BY_HANDLE_FILE_INFORMATION cur{};
  require(GetFileInformationByHandle(out, &cur) && ordinary(cur, false) && !cur.nFileSizeHigh &&
              !cur.nFileSizeLow,
          "file");
  if (!data.empty()) {
    DWORD n = 0;
    require(data.size() <= 0x7fffffff &&
                WriteFile(out, data.data(), static_cast<DWORD>(data.size()), &n, nullptr) &&
                n == data.size(),
            "write");
  }
  if (held) {
    *held = std::make_unique<FD>(out.fd);
    out.fd = INVALID_HANDLE_VALUE;
  } else
    out.done();
}
string digest(string_view data, bool isGit) {
  string result(isGit ? 20 : 32, '\0');
  auto alg = isGit ? BCRYPT_SHA1_ALG_HANDLE : BCRYPT_SHA256_ALG_HANDLE;
  require(data.size() <= 0x7fffffff &&
              BCryptHash(alg, nullptr, 0, reinterpret_cast<PUCHAR>(const_cast<char*>(data.data())),
                         static_cast<ULONG>(data.size()), reinterpret_cast<PUCHAR>(result.data()),
                         static_cast<ULONG>(result.size())) == 0,
          "digest");
  return result;
}
constexpr bool gitAlgorithm = true, trustAlgorithm = false;
Root hubDir(Root parent) {
  return directory(parent, "git-hub", true);
}
#else
using Root = int;
struct FD {
  int fd;
  explicit FD(int descriptor) : fd(descriptor) {}
  FD(const FD&) = delete;
  ~FD() {
    if (fd >= 0) close(fd);
  }
  operator int() const {
    return fd;
  }
  void done() {
    int old = fd;
    fd = -1;
    require(close(old) == 0, "close");
  }
};
#ifdef __APPLE__
// Walk from a trusted descriptor. O_NOFOLLOW on the leaf alone does not
// constrain intermediate symlinks. Reject mount changes below the root.
int walkAt(int root, string_view rel, int flags, mode_t mode, bool sameDevice) {
  struct stat base{};
  if (root < 0 || fstat(root, &base)) return -1;
  FD cursor(dup(root));
  if (cursor.fd < 0) return -1;
  while (!rel.empty()) {
    const auto slash = rel.find('/');
    const bool last = slash == string_view::npos;
    const string part(rel.substr(0, slash));
    if (part.empty() || part == ".." || part.find('\0') != string::npos) {
      errno = EINVAL;
      return -1;
    }
    const int options = (last ? flags : O_DIRECTORY | O_RDONLY) | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
    FD next(openat(cursor.fd, part.c_str(), options, last ? mode : 0));
    if (next.fd < 0) return -1;
    struct stat st{};
    if (fstat(next.fd, &st)) return -1;
    if (sameDevice && st.st_dev != base.st_dev) {
      errno = EXDEV;
      return -1;
    }
    std::swap(next.fd, cursor.fd);
    if (last) {
      int result = cursor.fd;
      cursor.fd = -1;
      return result;
    }
    rel.remove_prefix(slash + 1);
  }
  errno = EINVAL;
  return -1;
}
int openRoot(const char* path) {
  require(path[0] == '/' && path[1] && path[1] != '/', "bad root");
  FD base(open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  const int fd = walkAt(base, path + 1, O_RDONLY | O_DIRECTORY, 0, false);
  require(fd >= 0, "root");
  return fd;
}
int at(Root root, const string& name, int flags, mode_t mode = 0) {
  return walkAt(root, name, flags, mode, true);
}
#else
int openRoot(const char* path) {
  require(path[0] == '/' && path[1] && path[1] != '/', "bad root");
  open_how how{};
  how.flags = O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_RDONLY;
  how.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
  int fd = static_cast<int>(syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof(how)));
  if (fd < 0 && (errno == ENOSYS || errno == EINVAL || errno == EPERM)) throw Unsupported{};
  require(fd >= 0, "root");
  return fd;
}
int at(Root root, const string& name, int flags, mode_t mode = 0) {
  open_how how{};
  how.flags = flags | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
  how.resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV;
  how.mode = mode;
  return static_cast<int>(syscall(SYS_openat2, root, name.c_str(), &how, sizeof(how)));
}
#endif
void createFile(Root root, const string& name, string_view data, mode_t mode = 0600) {
  FD f(at(root, name, O_WRONLY | O_CREAT | O_EXCL, mode));
  require(f >= 0, "exclusive file");
  while (!data.empty()) {
    ssize_t n = write(f, data.data(), data.size());
    if (n < 0 && errno == EINTR) continue;
    require(n > 0, "write");
    data.remove_prefix(static_cast<size_t>(n));
  }
  f.done();
}
#ifdef __APPLE__
constexpr bool gitAlgorithm = true, trustAlgorithm = false;
string digest(string_view data, bool git) {
  require(data.size() <= UINT32_MAX, "digest input");
  string bytes(git ? CC_SHA1_DIGEST_LENGTH : CC_SHA256_DIGEST_LENGTH, '\0');
  const auto size = static_cast<CC_LONG>(data.size());
  auto* output = reinterpret_cast<unsigned char*>(bytes.data());
  require((git ? CC_SHA1(data.data(), size, output) : CC_SHA256(data.data(), size, output)) != nullptr,
          "digest");
  return bytes;
}
#else
string digest(string_view data, const EVP_MD* md) {
  require(md != nullptr && EVP_MD_size(md) > 0, "digest provider");
  string bytes(EVP_MD_size(md), '\0');
  unsigned len = 0;
  require(EVP_Digest(data.data(), data.size(), reinterpret_cast<unsigned char*>(bytes.data()), &len, md,
                     nullptr) == 1 &&
              len == bytes.size(),
          "digest");
  return bytes;
}
// Resolve the providers once. OpenSSL 3 otherwise repeats the provider
// lookup for each independent digest on the parallel reader threads.
#if OPENSSL_VERSION_NUMBER >= 0x30000000L
using Algorithm = std::unique_ptr<EVP_MD, decltype(&EVP_MD_free)>;
const Algorithm gitProvider{EVP_MD_fetch(nullptr, "SHA1", nullptr), EVP_MD_free};
const Algorithm trustProvider{EVP_MD_fetch(nullptr, "SHA256", nullptr), EVP_MD_free};
const auto* gitAlgorithm = gitProvider.get();
const auto* trustAlgorithm = trustProvider.get();
#else
const auto* gitAlgorithm = EVP_sha1();
const auto* trustAlgorithm = EVP_sha256();
#endif
#endif
Root hubDir(Root parent) {
  require(mkdirat(parent, "git-hub", 0700) == 0, "hub");
  const int hub = at(parent, "git-hub", O_RDONLY | O_DIRECTORY);
  require(hub >= 0, "hub folder");
  return hub;
}
#endif
void validate(string_view name) {
  require(!name.empty() && name.size() < 4096 && name.back() != '/' &&
              name.find_first_of("<>:\"\\|?*") == string_view::npos,
          "path");
  for (unsigned char ch : name) require(ch >= 32, "control");
  while (!name.empty()) {
    auto split = name.find('/');
    auto part = name.substr(0, split);
    require(
        !part.empty() && part.back() != '.' && part.back() != ' ' && part != ".git" && part.size() <= 255,
        "component");
    if (split == string_view::npos) break;
    name.remove_prefix(split + 1);
  }
}
#ifdef _WIN32
constexpr size_t defaultChunk = 250;
#else
constexpr size_t defaultChunk = 400;
#endif
// Some Apple libc++ versions lack jthread. Join every started worker even
// if a later thread cannot start or the concurrent packer throws.
class Workers {
  vector<std::thread> threads;

 public:
  Workers() = default;
  Workers(const Workers&) = delete;
  Workers& operator=(const Workers&) = delete;
  template <class... Args>
  void start(Args&&... args) {
    threads.emplace_back(std::forward<Args>(args)...);
  }
  void join() {
    for (auto& thread : threads) thread.join();
    threads.clear();
  }
  ~Workers() {
    join();
  }
};
template <class Work>
void parallel(size_t count, const Work& work, size_t chunk = defaultChunk) {
  require(chunk > 0, "worker chunk");
#ifdef _WIN32
  unsigned n = std::min<unsigned>(16, 1 + static_cast<unsigned>(count / chunk));
#else
  unsigned n = std::min<unsigned>(4, 1 + static_cast<unsigned>(count / chunk));
#endif
  vector<std::exception_ptr> errors(n);
  auto execute = [&](unsigned k) {
    try {
      for (size_t i = count * k / n; i < count * (k + 1) / n; ++i) work(i);
    } catch (...) {
      errors[k] = std::current_exception();
    }
  };
  Workers threads;
  for (unsigned k = 1; k < n; ++k) threads.start(execute, k);
  execute(0);
  threads.join();
  for (auto& err : errors)
    if (err) std::rethrow_exception(err);
}
string hex(string_view bytes) {
  constexpr char digits[] = "0123456789abcdef";
  string out;
  out.reserve(bytes.size() * 2);
  for (unsigned char c : bytes) {
    out += digits[c >> 4];
    out += digits[c & 15];
  }
  return out;
}
string sha(string_view data) {
  return hex(digest(data, trustAlgorithm));
}
string gitId(const char* kind, const string& data) {
  return digest(string(kind) + " " + to_string(data.size()) + '\0' + data, gitAlgorithm);
}
struct File {
  string name, hash, oid, bytes;
  size_t size = 0, offset = 0, length = 0;
  uint64_t identity = 0;
#ifdef _WIN32
  std::unique_ptr<FD> pinned;
  FILETIME modified{};
#endif
  bool executable = false;
};
#ifdef _WIN32
void inspect(Root root, File& file, bool first, std::atomic<size_t>& total) {
  FD f(file.pinned ? file.pinned->fd : child(root, file.name, false, false));
  if (file.pinned) {
    file.pinned->fd = INVALID_HANDLE_VALUE;
    LARGE_INTEGER start{};
    require(SetFilePointerEx(f, start, nullptr, FILE_BEGIN) != 0, "rewind");
  }
  BY_HANDLE_FILE_INFORMATION before{}, after{};
  if (!GetFileInformationByHandle(f, &before) || !ordinary(before, false) || before.nFileSizeHigh)
    throw Unavailable{};
  if (!first && !file.oid.empty() && CompareFileTime(&file.modified, &before.ftLastWriteTime))
    throw Changed{};
  size_t size = before.nFileSizeLow;
  if (size > maxFile || total.fetch_add(size, std::memory_order_relaxed) + size > maxTotal)
    throw Unavailable{};
  if (!first && (file.size != size || file.executable)) throw Changed{};
  string data(size, '\0');
  DWORD n = 0;
  if (size && (!ReadFile(f, data.data(), static_cast<DWORD>(data.size()), &n, nullptr) || n != size))
    throw Changed{};
  if (!GetFileInformationByHandle(f, &after) || !ordinary(after, false) || after.nFileSizeHigh ||
      after.nFileSizeLow != size || CompareFileTime(&before.ftLastWriteTime, &after.ftLastWriteTime))
    throw Changed{};
  auto id = (static_cast<uint64_t>(after.nFileIndexHigh) << 32) | after.nFileIndexLow;
  if (!id) throw Unavailable{};
  if (!first && file.identity && file.identity != id) throw Changed{};
  file.identity = id;
  FILE_STANDARD_INFO info{};
  if (!GetFileInformationByHandleEx(f, FileStandardInfo, &info, sizeof(info)) || info.DeletePending ||
      info.NumberOfLinks != 1)
    throw Changed{};
  f.done();
  if (first) file.modified = before.ftLastWriteTime;
  if (first) {
    file.size = size;
    file.hash = sha(data);
    file.oid = gitId("blob", data);
    file.bytes = std::move(data);
  } else if (!file.oid.empty() ? file.bytes != data : sha(data) != file.hash)
    throw Changed{};
}
#else
void inspect(Root root, File& file, bool first, std::atomic<size_t>& total) {
  FD f(at(root, file.name, O_RDONLY));
  if (f < 0) {
    if (errno == EXDEV) throw Unavailable{};
    throw Changed{};
  }
  struct stat st{};
  if (fstat(f, &st) || !S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_size < 0) throw Unavailable{};
  auto n = static_cast<size_t>(st.st_size);
  if (n > maxFile || total.fetch_add(n, std::memory_order_relaxed) + n > maxTotal) throw Unavailable{};
  if (!st.st_ino) throw Unavailable{};
  if (!first && file.identity && file.identity != st.st_ino) throw Changed{};
  file.identity = st.st_ino;
  bool executable = (st.st_mode & 0111) != 0;
  if (!first && (file.size != n || file.executable != executable)) throw Changed{};
  string content(n, '\0');
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(f, content.data() + got, n - got);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) throw Changed{};
    got += static_cast<size_t>(r);
  }
  struct stat after{};
  if (fstat(f, &after) || after.st_size != st.st_size || after.st_mode != st.st_mode ||
      after.st_nlink != 1 ||
#ifdef __APPLE__
      after.st_ctimespec.tv_sec != st.st_ctimespec.tv_sec ||
      after.st_ctimespec.tv_nsec != st.st_ctimespec.tv_nsec)
#else
      after.st_ctim.tv_sec != st.st_ctim.tv_sec || after.st_ctim.tv_nsec != st.st_ctim.tv_nsec)
#endif
    throw Changed{};
  f.done();
  if (first) {
    file.hash = sha(content);
    file.oid = gitId("blob", content);
    file.size = n;
    file.executable = executable;
    file.bytes = std::move(content);
  } else if (!file.oid.empty() ? file.bytes != content : sha(content) != file.hash)
    throw Changed{};
}
#endif
void pass(Root root, vector<File>& files, bool first) {
  std::atomic<size_t> sum = 0;
  parallel(files.size(), [&](size_t i) { inspect(root, files[i], first, sum); });
}
void be(string& result, uint32_t n) {
  for (int bits = 24; bits >= 0; bits -= 8) result += static_cast<char>(n >> bits);
}
struct Object {
  string oid;
  uint32_t crc, offset;
};
struct Pack {
  string bytes = string("PACK\0\0\0\2\0\0\0\0", 12);
  vector<Object> entries;
  std::unordered_map<string, string> ids;
  z_stream stream{};
  Pack() {
    require(deflateInit(&stream, Z_BEST_SPEED) == Z_OK, "initialize deflate");
  }
  ~Pack() {
    deflateEnd(&stream);
  }
  void put(unsigned type, const string& id, const string& data, File* item = nullptr) {
    size_t offset = bytes.size(), n = data.size();
    unsigned b = (type << 4) | (n & 15);
    for (n >>= 4; n; n >>= 7) {
      bytes += static_cast<char>(b | 128);
      b = n & 127;
    }
    bytes += static_cast<char>(b);
    size_t begin = bytes.size();
    if (data.size() <= 1024) {
      // RFC 1950 wrapper around one final, stored RFC 1951 block. An
      // independent deflater cannot reduce most individual short source lines.
      uint16_t length = static_cast<uint16_t>(data.size());
      bytes.append("\x78\x01\x01", 3);
      for (auto x : {length, static_cast<uint16_t>(~length)}) {
        bytes += static_cast<char>(x & 255);
        bytes += static_cast<char>(x >> 8);
      }
      bytes += data;
      be(bytes,
         static_cast<uint32_t>(adler32_z(1, reinterpret_cast<const Bytef*>(data.data()), data.size())));
    } else {
      require(deflateReset(&stream) == Z_OK, "deflate reset");
      require(data.size() <= maxTotal, "deflate size");
      auto space = deflateBound(&stream, static_cast<uLong>(data.size()));
      bytes.resize(begin + space);
      stream.next_in = reinterpret_cast<Bytef*>(const_cast<char*>(data.data()));
      stream.avail_in = static_cast<uInt>(data.size());
      stream.next_out = reinterpret_cast<Bytef*>(bytes.data() + begin);
      stream.avail_out = static_cast<uInt>(space);
      require(deflate(&stream, Z_FINISH) == Z_STREAM_END && !stream.avail_in, "deflate");
      bytes.resize(begin + stream.total_out);
    }
    if (item) {
      item->offset = begin;
      item->length = bytes.size() - begin;
    }
    auto crc = crc32_z(0, reinterpret_cast<const Bytef*>(bytes.data() + offset), bytes.size() - offset);
    entries.push_back({id, static_cast<uint32_t>(crc), static_cast<uint32_t>(offset)});
  }
  string finish() {
    uint32_t count = static_cast<uint32_t>(entries.size());
    for (int i = 0; i < 4; i++) bytes[8 + i] = static_cast<char>(count >> (24 - 8 * i));
    auto sum = digest(bytes, gitAlgorithm);
    bytes += sum;
    string index;
    index.reserve(8 + 256 * 4 + count * 28 + 40);
    be(index, 0xff744f63u);
    be(index, 2);
    std::sort(entries.begin(), entries.end(),
              [](const Object& a, const Object& b) { return a.oid < b.oid; });
    unsigned pos = 0;
    for (unsigned i = 0; i < 256; i++) {
      while (pos < count && static_cast<unsigned char>(entries[pos].oid[0]) <= i) ++pos;
      be(index, pos);
    }
    for (auto& entry : entries) index += entry.oid;
    for (auto& entry : entries) be(index, entry.crc);
    for (auto& entry : entries) be(index, entry.offset);
    index += sum;
    index += digest(index, gitAlgorithm);
    return index;
  }
};
struct Directory {
  std::map<string, Directory> dirs;
  std::map<string, const File*> leaves;
  void add(const File& f) {
    auto* dir = this;
    size_t pos = 0;
    for (;;) {
      auto slash = f.name.find('/', pos);
      auto key = f.name.substr(pos, slash - pos);
      if (slash == string::npos) {
        require(!dir->dirs.contains(key) && dir->leaves.emplace(key, &f).second, "path collision");
        return;
      }
      require(!dir->leaves.contains(key), "file parent");
      dir = &dir->dirs[key];
      pos = slash + 1;
    }
  }
  string writeTree(Pack& pack) const {
    // Both maps are ordered. Git compares a directory as if its name ended in
    // '/'. Merge the two sequences instead of constructing a third map.
    string body;
    body.reserve(48 * (dirs.size() + leaves.size()));
    auto file = leaves.begin();
    auto append = [&] {
      const auto& [name, f] = *file++;
      body.append(f->executable ? "100755 " : "100644 ").append(name);
      body.push_back('\0');
      body.append(f->oid);
    };
    for (const auto& [name, child] : dirs) {
      const auto key = name + "/";
      while (file != leaves.end() && file->first < key) append();
      body.append("40000 ").append(name);
      body.push_back('\0');
      body.append(child.writeTree(pack));
    }
    while (file != leaves.end()) append();
    auto id = gitId("tree", body), tag = "tree:" + sha(body);
    auto [it, added] = pack.ids.emplace(id, tag);
    require(added || it->second == tag, "tree identity conflict");
    if (added) pack.put(2, id, body);
    return id;
  }
};
void verifyDirs(Root root, const Directory& dir, bool git);
void capture(Root root, const char* stage, bool simple) {
  vector<File> files;
  files.reserve(maxEntries);
  string line;
  while (std::getline(std::cin, line)) {
    validate(line);
    files.emplace_back().name = std::move(line);
    require(files.size() <= maxEntries, "entry limit");
  }
  require(std::cin.eof(), "read plan");
  pass(root, files, true);

  // Only pack immutable first-pass bytes in memory. The second set of
  // opens checks the source independently, including identity and bytes.
  // It owns File::identity until joined. The packer owns offset and length.
  std::exception_ptr failure;
  auto recheck = [&] {
    try {
      pass(root, files, false);
    } catch (...) {
      failure = std::current_exception();
    }
  };
  Workers verifier;
  if (files.size() >= 256)
    verifier.start(recheck);
  else
    recheck();
  Directory rootTree;
  Pack pack;
  size_t total = 0;
  for (const auto& f : files) total += f.size;
  if (stage) {
    pack.ids.reserve(files.size());
    pack.entries.reserve(files.size() + 64);
  }
  pack.bytes.reserve(total + files.size() * 70);
  string meta = "{\"files\":{", blobs;
  meta.reserve(files.size() * 157);
  blobs.reserve(files.size() * 90);
  for (auto& f : files) {
    rootTree.add(f);
    if (stage) {
      auto [entry, created] = pack.ids.emplace(f.oid, f.hash);
      require(created || entry->second == f.hash, "object identity conflict");
      if (created) {
        pack.put(3, f.oid, f.bytes, &f);
        if (!blobs.empty()) blobs += ',';
        blobs.push_back('"');
        blobs.append(f.hash).append("\":[").append(to_string(f.offset));
        blobs.push_back(',');
        blobs.append(to_string(f.length));
        blobs.push_back(']');
      }
    }
    if (&f != &files.front()) meta += ',';
    meta.push_back('"');
    meta.append(f.name).append("\":{\"sha256\":\"").append(f.hash).append("\",\"size\":");
    meta.append(to_string(f.size)).append(",\"executable\":").append(f.executable ? "true}" : "false}");
  }
  string tree, commit, index;
  if (stage) {
    tree = rootTree.writeTree(pack);
    const string identity = "Neko Workspace <workspace@neko.invalid> 946684800 +0000";
    auto body = "tree " + hex(tree) + "\nauthor " + identity + "\ncommitter " + identity + "\n\nneko\n";
    commit = gitId("commit", body);
    require(!pack.ids.contains(commit), "commit identity conflict");
    pack.put(1, commit, body);
    index = pack.finish();
  }
  verifier.join();
  if (failure) std::rethrow_exception(failure);
  if (simple) {
    try {
      verifyDirs(root, rootTree, true);
    } catch (const std::runtime_error&) {
      throw Changed{};
    }
  }
  meta += "},\"count\":" + to_string(files.size()) + ",\"bytes\":" + to_string(total);
  // A read-only verification takes no destination argument. It cannot create
  // a hub, copy objects or open the project's Git metadata.
  if (!stage) {
    std::cout << meta << '}';
    return;
  }
  require(pack.bytes.size() < 16 * 1024 * 1024, "pack limit");
  FD parent(openRoot(stage));
  FD hub(hubDir(parent));
  createFile(hub, "base.pack", pack.bytes);
  createFile(hub, "base.idx", index);
  meta += ",\"gitPool\":{\"commit\":\"" + hex(commit) + "\",\"tree\":\"" + hex(tree) + "\",\"pack\":\"" +
          hex(pack.bytes.substr(pack.bytes.size() - 20)) + "\",\"packSha256\":\"" + sha(pack.bytes) +
          "\",\"indexSha256\":\"" + sha(index) + "\",\"storage\":\"compact-v1\",\"blobs\":{" + blobs +
          "}}}";
  std::cout << meta;
  require(std::cout.good(), "send result");
}
size_t integer(string_view& line) {
  size_t n = 0;
  auto split = line.find('\t');
  require(split != string_view::npos, "number");
  const char* end = line.data() + split;
  auto result = std::from_chars(line.data(), end, n);
  require(result.ec == std::errc() && result.ptr == end, "invalid number");
  line.remove_prefix(split + 1);
  return n;
}
#ifdef _WIN32
void createDirs(Root root, const Directory& dir) {
  for (auto& [name, item] : dir.dirs) {
    FD nested(directory(root, name, true));
    createDirs(nested, item);
  }
}
void verifyEntries(Root root, const Directory& dir, bool git) {
  alignas(16) std::array<unsigned char, 65536> entries;
  auto kind = FileIdBothDirectoryRestartInfo;
  size_t count = 0;
  while (GetFileInformationByHandleEx(root, kind, entries.data(), static_cast<DWORD>(entries.size()))) {
    kind = FileIdBothDirectoryInfo;
    DWORD offset = 0;
    for (;;) {
      auto* entry = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(entries.data() + offset);
      auto name = narrow({entry->FileName, entry->FileNameLength / sizeof(wchar_t)});
      if (name != "." && name != "..") {
        ++count;
        require(!(entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), "reparse point");
        if (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
          require((git && name == ".git") || dir.dirs.contains(name), "extra directory");
        } else {
          auto found = dir.leaves.find(name);
          require(found != dir.leaves.end() &&
                      found->second->identity == static_cast<uint64_t>(entry->FileId.QuadPart) &&
                      static_cast<uint64_t>(entry->EndOfFile.QuadPart) == found->second->size,
                  "inventory");
          const auto& item = *found->second;
          if (!item.oid.empty()) {
            const auto stamp =
                (static_cast<uint64_t>(item.modified.dwHighDateTime) << 32) | item.modified.dwLowDateTime;
            require(stamp == static_cast<uint64_t>(entry->LastWriteTime.QuadPart), "last write");
          }
        }
      }
      if (!entry->NextEntryOffset) break;
      require(entry->NextEntryOffset < entries.size() - offset, "directory offset");
      offset += entry->NextEntryOffset;
    }
  }
  require(
      GetLastError() == ERROR_NO_MORE_FILES && count == dir.dirs.size() + dir.leaves.size() + (git ? 1 : 0),
      "tree mismatch");
}
void verifyDirs(Root root, const Directory& dir, bool git) {
  if (!dir.leaves.empty() || !dir.dirs.empty() || git) verifyEntries(root, dir, git);
  for (auto& [name, item] : dir.dirs) {
    FD sub(directory(root, name, false));
    verifyDirs(sub, item, false);
  }
}
#else
void createDirs(Root root, const Directory& dir) {
  for (auto& [name, child] : dir.dirs) {
    require(mkdirat(root, name.c_str(), 0700) == 0, "mkdir");
    FD sub(at(root, name, O_DIRECTORY | O_RDONLY));
    require(sub >= 0, "open directory");
    createDirs(sub, child);
  }
}
void verifyDirs(Root root, const Directory& dir, bool git) {
  FD reopened(at(root, ".", O_RDONLY | O_DIRECTORY));
  require(reopened >= 0, "directory");
  DIR* opened = fdopendir(reopened.fd);
  require(opened != nullptr, "enumerate");
  reopened.fd = -1;
  auto release = [](DIR* p) { closedir(p); };
  std::unique_ptr<DIR, decltype(release)> handle(opened, release);
  size_t count = 0;
  for (;;) {
    errno = 0;
    auto entry = readdir(opened);
    if (!entry) {
      require(!errno, "list");
      break;
    }
    string name = entry->d_name;
    if (name == "." || name == "..") continue;
    ++count;
    if ((git && name == ".git") || dir.dirs.contains(name)) {
      FD child(at(root, name, O_DIRECTORY | O_RDONLY));
      require(child >= 0, "unexpected folder");
      if (name != ".git") verifyDirs(child, dir.dirs.at(name), false);
    } else {
      const auto item = dir.leaves.find(name);
      require(item != dir.leaves.end() && entry->d_type == DT_REG && item->second->identity == entry->d_ino,
              "unexpected entry");
    }
  }
  require(count == dir.dirs.size() + dir.leaves.size() + (git ? 1 : 0), "tree mismatch");
}
#endif
#ifdef _WIN32
// A prepared checkout is private until the host consumes it. Hold only the
// temporary copy, never a project file. Change notifications catch transient
// additions even when the added path no longer exists at the final inventory.
struct ChangeWatch {
  FD stream, event;
  OVERLAPPED request{};
  alignas(16) std::array<unsigned char, 32768> buffer{};
  explicit ChangeWatch(const char* name)
      : stream(CreateFileW((L"\\\\?\\" + widen(name)).c_str(), FILE_LIST_DIRECTORY, FILE_SHARE_READ,
                           nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT |
                               FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, nullptr)),
        event(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {
    require(stream.fd != INVALID_HANDLE_VALUE && event.fd, "watch handles");
    request.hEvent = event.fd;
    constexpr DWORD mask = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
                           FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE |
                           FILE_NOTIFY_CHANGE_CREATION | FILE_NOTIFY_CHANGE_ATTRIBUTES |
                           FILE_NOTIFY_CHANGE_SECURITY;
    require(ReadDirectoryChangesW(stream, buffer.data(), static_cast<DWORD>(buffer.size()), TRUE,
                                  mask, nullptr, &request, nullptr) != 0, "watch");
  }
  void check() {
    require(WaitForSingleObject(event, 0) == WAIT_TIMEOUT && request.Internal == STATUS_PENDING,
            "prepared checkout changed");
  }
  ~ChangeWatch() {
    CancelIoEx(stream, &request);
    DWORD count = 0;
    GetOverlappedResult(stream, &request, &count, TRUE);
  }
};

void onlyDefaultStream(Root handle, bool dir) {
  alignas(16) std::array<unsigned char, 2048> raw{};
  if (!GetFileInformationByHandleEx(handle, FileStreamInfo, raw.data(), static_cast<DWORD>(raw.size()))) {
    require(dir && GetLastError() == ERROR_HANDLE_EOF, "stream information");
    return;
  }
  const auto* entry = reinterpret_cast<const FILE_STREAM_INFO*>(raw.data());
  require(!entry->NextEntryOffset && entry->StreamNameLength <= raw.size() - sizeof(FILE_STREAM_INFO) &&
              entry->StreamNameLength % sizeof(wchar_t) == 0,
          "alternate stream");
  const std::wstring_view stream(entry->StreamName, entry->StreamNameLength / sizeof(wchar_t));
  require(stream == L"::$DATA" ||
              (dir && (stream == L":$I30:$INDEX_ALLOCATION" || stream == L"::$INDEX_ALLOCATION")),
          "unexpected stream");
}

void recheckPinned(File& item) {
  Root file = *item.pinned;
  FILE_STANDARD_INFO state{};
  require(GetFileInformationByHandleEx(file, FileStandardInfo, &state, sizeof(state)) &&
              !state.Directory && !state.DeletePending && state.NumberOfLinks == 1 &&
              state.EndOfFile.QuadPart == static_cast<LONGLONG>(item.size), "link or size");
  onlyDefaultStream(file, false);
  string bytes(item.size, '\0');
  DWORD n = 0;
  OVERLAPPED pos{};
  require((!item.size || (ReadFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &n, &pos) &&
                          n == item.size)) &&
              sha(bytes) == item.hash, "prepared content");
}

using GuardedDirs = vector<std::pair<const Directory*, std::unique_ptr<FD>>>;
void pinDirectories(Root current, const Directory& dir, GuardedDirs& held) {
  for (auto& [name, nested] : dir.dirs) {
    require(held.size() < maxEntries, "directory limit");
    auto pinned = std::make_unique<FD>(directory(current, name, false));
    Root handle = *pinned;
    held.emplace_back(&nested, std::move(pinned));
    pinDirectories(handle, nested, held);
  }
}

void guardWorkspace(Root root, const char* name) {
  ChangeWatch change(name);
  vector<File> files;
  size_t total = 0;
  string line;
  while (std::getline(std::cin, line) && line != "SEAL") {
    require(files.size() < maxPinned + 6 && line.size() < 4250, "guard limit");
    string_view row(line);
    auto& file = files.emplace_back();
    file.size = integer(row);
    require(row.size() > 65 && row[64] == '\t', "guard record");
    file.hash = row.substr(0, 64);
    file.name = row.substr(65);
    const bool metadata = file.name.starts_with(".git/");
    validate(metadata ? string_view(file.name).substr(5) : string_view(file.name));
    require(std::count(file.name.begin(), file.name.end(), '/') <= 128 &&
                file.size <= (metadata ? 16 * 1024 * 1024 : maxFile), "guard file");
    total += file.size;
    require(total <= 48 * 1024 * 1024, "guard bytes");
  }
  require(line == "SEAL" && files.size() > 6, "incomplete seal");
  Directory tree;
  for (const auto& file : files) tree.add(file);
  tree.dirs.at(".git").dirs["refs"].dirs["heads"];
  GuardedDirs dirs;
  pinDirectories(root, tree, dirs);
  auto inventory = [&] {
    onlyDefaultStream(root, true);
    verifyEntries(root, tree, false);
    // One directory enumeration can cover hundreds of files. Use smaller
    // groups for these independent handles, retaining the same worker cap.
    parallel(dirs.size(), [&](size_t i) {
      auto& [node, pinned] = dirs[i];
      onlyDefaultStream(*pinned, true);
      verifyEntries(*pinned, *node, false);
    }, 4);
    change.check();
  };
  parallel(files.size(), [&](size_t i) {
    auto& file = files[i];
    file.pinned = std::make_unique<FD>(child(root, file.name, false, false, true));
    BY_HANDLE_FILE_INFORMATION info{};
    require(GetFileInformationByHandle(*file.pinned, &info) && ordinary(info, false), "guard handle");
    file.identity = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
    require(file.identity != 0, "guard identity");
    recheckPinned(file);
  });
  inventory();
  const auto expires = std::chrono::steady_clock::now() + std::chrono::seconds(45);
  auto accept = [&](const char* next) {
    require(std::getline(std::cin, line) && line == next && std::chrono::steady_clock::now() < expires,
            "expired or revoked");
    change.check();
  };
  std::cout << "SEALED " << files.size() << std::endl;
  accept("CLAIM");
  parallel(files.size(), [&](size_t i) { recheckPinned(files[i]); });
  inventory();
  std::cout << "CONFIRMED " << files.size() << std::endl;
  accept("RELEASE");
  parallel(files.size(), [&](size_t i) { files[i].pinned->done(); });
  // Retain all directory pins until HANDOFF. On Windows Server the last
  // close of .git can deliver a deferred last-write notification. Closing
  // it here invalidates an unchanged grant. Keep every watch filter active
  // through authorization. The parent waits for process exit (all pins
  // closed) before exposing the path to a member.
  change.check();
  std::cout << "RELEASED " << files.size() << std::endl;
  // Keep the root and the recursive watch alive while the host checks the
  // current call again. No member has received this directory yet.
  accept("HANDOFF");
  std::cout << "HANDED " << files.size() << std::endl;
}
#endif

void checkout(Root root) {
  string line;
  vector<File> files;
  files.reserve(maxEntries);
  size_t total = 0;
  while (std::getline(std::cin, line) && !line.empty()) {
    string_view row(line);
    auto& file = files.emplace_back();
    file.offset = integer(row);
    file.length = integer(row);
    file.size = integer(row);
    auto mode = integer(row);
    file.executable = mode != 0;
    require(mode <= 1 && row.size() > 65 && row[64] == '\t', "record");
    file.hash = row.substr(0, 64);
    file.name = row.substr(65);
    validate(file.name);
    total += file.size;
    require(file.size <= maxFile && total <= maxTotal && files.size() <= maxEntries, "size");
  }
  require(line.empty() && !std::cin.eof(), "separator");
  string data;
  std::array<char, 65536> block{};
  while (std::cin) {
    std::cin.read(block.data(), block.size());
    data.append(block.data(), static_cast<size_t>(std::cin.gcount()));
    require(data.size() <= 16 * 1024 * 1024, "oversized pack");
  }
  require(std::cin.eof() && data.size() >= 32 && data.starts_with("PACK"), "pack");
  Directory tree;
  for (auto& file : files) tree.add(file);
  createDirs(root, tree);
  parallel(files.size(), [&](size_t i) {
    const auto& f = files[i];
    require(f.offset > 12 && f.offset <= data.size() - 20 && f.length >= 8 &&
                f.length <= data.size() - 20 - f.offset,
            "range");
    string bytes(f.size + 1, '\0');
    uLongf len = static_cast<uLongf>(bytes.size());
    uLong span = static_cast<uLong>(f.length);
    auto code = uncompress2(reinterpret_cast<Bytef*>(bytes.data()), &len,
                            reinterpret_cast<const Bytef*>(data.data() + f.offset), &span);
    require(code == Z_OK && len == f.size && span == f.length, "inflate");
    bytes.resize(len);
    require(sha(bytes) == f.hash, "content mismatch");
#ifdef _WIN32
    // Hold exclusive creation handles until the independent readback. Close
    // every handle and match the final inventory before reporting success.
    createFile(root, f.name, bytes, 0600, files.size() <= maxPinned ? &files[i].pinned : nullptr);
#else
    createFile(root, f.name, bytes, f.executable ? 0700 : 0600);
#endif
  });
  pass(root, files, false);
  verifyDirs(root, tree, true);
  std::cout << "verified\n";
}
}  // namespace
#ifdef _WIN32
int wmain(int argc, wchar_t** original) {
#else
int main(int argc, char** argv) {
#endif
  try {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    vector<string> argv;
    for (int i = 0; i < argc; ++i) argv.emplace_back(narrow(original[i]));
#endif
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    require(argc == 3 || argc == 4, "arguments");
    FD root(openRoot(string(argv[2]).c_str()));
    if (argc == 4 && string_view(argv[1]) == "capture")
      capture(root, string(argv[3]).c_str(), false);
    else if (argc == 4 && string_view(argv[1]) == "capture-exact")
      capture(root, string(argv[3]).c_str(), true);
    else if (argc == 3 && string_view(argv[1]) == "scan")
      capture(root, nullptr, false);
    else if (argc == 3 && string_view(argv[1]) == "scan-exact")
      capture(root, nullptr, true);
    else if (argc == 3 && string_view(argv[1]) == "checkout")
      checkout(root);
#ifdef _WIN32
    else if (argc == 3 && string_view(argv[1]) == "guard")
      guardWorkspace(root, argv[2].c_str());
#endif
    else
      require(false, "mode");
    return 0;
  } catch (const Changed&) {
    return 3;
  } catch (const Unsupported&) {
    // Only returned before writing any checkout or publishing any snapshot.
    return 5;
  } catch (const Unavailable&) {
    return 4;
  } catch (const std::exception& e) {
    std::cerr << e.what() << '\n';
    return 2;
  }
}
