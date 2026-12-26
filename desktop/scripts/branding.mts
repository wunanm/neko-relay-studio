import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'

export const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// Both development and installed launchers get the same icon and version.
// Write a new executable. Keep the original Electron distribution unchanged.
export async function brand(source: string, destination: string) {
  const exe = NtExecutable.from(await readFile(source))
  const resources = NtExecutableResource.from(exe)
  const icon = Data.IconFile.from(await readFile(new URL('../app.ico', import.meta.url)))
  const [group] = Resource.IconGroupEntry.fromEntries(resources.entries)
  Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    group.id,
    group.lang,
    icon.icons.map((i) => i.data)
  )
  const [info] = Resource.VersionInfo.fromEntries(resources.entries)
  const language = Number(info.lang)
  if (!Number.isSafeInteger(language)) throw Error('无效的版本资源语言 ID')
  info.setFileVersion(version, language)
  info.setProductVersion(version, language)
  for (const translation of info.getAllLanguagesForStringValues()) {
    info.setStringValues(translation, {
      ProductName: 'Neko Relay Studio',
      FileDescription: 'Neko Relay Studio',
      CompanyName: 'Gemineko Studio',
      InternalName: 'neko',
      OriginalFilename: 'neko.exe',
    })
  }
  info.outputToResourceEntries(resources.entries)
  resources.outputResource(exe)
  await writeFile(destination, Buffer.from(exe.generate()), { flag: 'wx' })
}
