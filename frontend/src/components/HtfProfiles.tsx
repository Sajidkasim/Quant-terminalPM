import { useState } from 'react'
import type { HtfSettings } from '../types'
import { pickRules, profileKey, readProfiles, type Profile } from '../htfProfiles'

export function HtfProfiles({ settings, apply }: { settings: HtfSettings; apply: (s: HtfSettings) => void }) {
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [name, setName] = useState('')
  const [selected, setSelected] = useState('')
  const [message, setMessage] = useState('')
  const [confirm, setConfirm] = useState('')
  const [undo, setUndo] = useState<Profile>()
  const [blocked, setBlocked] = useState(false)
  const current = profiles.find(p => p.name === selected)
  const key = name.trim()

  function read() {
    try {
      const data = readProfiles(localStorage.getItem(profileKey), settings)
      setBlocked(false)
      setProfiles(data)
      return data
    } catch {
      setBlocked(true)
      setMessage('Could not read saved setups in this browser. Existing setups have been left alone.')
      return null
    }
  }
  function write(data: Profile[]) {
    try {
      localStorage.setItem(profileKey, JSON.stringify(data))
      setProfiles(data)
      setConfirm('')
      return true
    } catch {
      setMessage('The browser could not store this change.')
      return false
    }
  }
  function save(form: HTMLFormElement | null) {
    if (!key || !form?.reportValidity()) return
    const list = read()
    if (!list) return
    const rules = pickRules(settings)
    if (Object.values(rules).some(x => typeof x === 'number' && !Number.isFinite(x))) {
      setMessage('Finish entering the numbers in this setup first.')
      return
    }
    if (list.some(p => p.name.toLowerCase() === key.toLowerCase())) {
      setMessage('This name is in use. Pick another name to keep both versions.')
      return
    }
    if (!write([...list, { name: key, rules }])) return
    setMessage('Saved “' + key + '” in this browser.')
    setSelected(key)
    setName('')
  }
  function remove(profile: Profile) {
    if (confirm !== profile.name) { setConfirm(profile.name); return }
    const list = read()
    if (!list || !write(list.filter(p => p.name !== profile.name))) return
    setMessage('Removed “' + profile.name + '”.')
    setUndo(profile)
    setSelected('')
  }
  return <details className="htf-advanced htf-profiles" onToggle={e => {
    if (e.currentTarget.open) { setConfirm(''); setMessage(''); read() }
  }}>
    <summary>My setups <span>Save and load rules in this browser</span></summary>
    <div className="htf-more">
      <p>Keep the current months, data, contract, sizing and costs. Loading rules will replace your current strategy choices.</p>
      <div className="htf-profile-row">
        <input type="text" placeholder="Name this setup" aria-label="Setup name" maxLength={60} value={name}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(e.currentTarget.form) } }}
          onChange={e => { setName(e.target.value); setConfirm(''); setMessage('') }} />
        <button type="button" className="btn btn-ghost btn-sm" disabled={!key || blocked}
          onClick={e => save(e.currentTarget.form)}>Save setup</button>
      </div>
      {!!profiles.length && <div className="htf-profile-row">
        <select aria-label="Saved setup" value={current?.name ?? ''} onChange={e => {
          setSelected(e.target.value); setMessage(''); setConfirm('')
        }}>
          <option value="">Choose a setup</option>
          {profiles.map(p => <option key={p.name}>{p.name}</option>)}
        </select>
        <button type="button" className="btn btn-ghost btn-sm" disabled={!current || blocked} onClick={() => {
          if (!current) return
          apply({ ...settings, ...current.rules })
          setConfirm('')
          setMessage('Loaded “' + current.name + '”. Review the rules before running.')
        }}>Load rules</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={!current || blocked}
          onClick={() => current && remove(current)}>{current && confirm === current.name ? 'Confirm removal' : 'Remove'}</button>
      </div>}
      {message && <p role="status">{message}</p>}
      {undo && <button type="button" className="btn-link" onClick={() => {
        const list = read()
        if (!list || list.some(p => p.name === undo.name)) return
        if (write([...list, undo])) { setMessage('Setup restored.'); setUndo(undefined); setSelected(undo.name) }
      }}>Restore {undo.name}</button>}
    </div>
  </details>
}
