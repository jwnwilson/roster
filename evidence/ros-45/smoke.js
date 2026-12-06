(() => ({ title: document.title, url: location.href, text: document.body.innerText.slice(0, 400).replace(/\s+/g, ' ') }))()
